import { createSaleKey } from '../domain/sale.js';
import {
  SteamWishlistError,
  isTransientItemError,
  type KnownGameDetails,
  type WishlistItem,
  type WishlistItemError,
} from '../domain/steam.js';
import type { UserConfig } from '../domain/user-config.js';
import type { NotificationCandidate } from '../domain/wishlist-state.js';
import type { StoreCountryCode } from '../domain/store-country.js';
import { CheckStateRepository } from '../persistence/check-state-repository.js';
import { UserConfigRepository } from '../persistence/user-config-repository.js';
import { WishlistStateRepository } from '../persistence/wishlist-state-repository.js';
import type { SteamClient } from '../steam/steam-client.js';
import { UserOperationCoordinator } from './user-operation-coordinator.js';
import { PersistenceWorkQueue } from './persistence-work-queue.js';

export type CheckResult =
  | { readonly status: 'not-configured' }
  | { readonly status: 'already-running' }
  | { readonly status: 'disabled' }
  | { readonly status: 'cooldown'; readonly retryAfterSeconds: number }
  | {
      readonly status: 'success';
      readonly checkedCount: number;
      readonly notificationCandidates: readonly NotificationCandidate[];
      /** Items Steam could not return this time; retried on the next check. */
      readonly failedItems: readonly WishlistItemError[];
      /** Items not sold in the Store region or no longer listed: facts, not failures. */
      readonly unavailableItems: readonly WishlistItemError[];
      /** Released games whose price could not be confirmed; unreleased games are not counted. */
      readonly unknownPriceCount: number;
      readonly upcomingCount: number;
      readonly wishlistItems: readonly WishlistItem[];
      readonly steamId64: string;
      readonly language: import('../domain/user-config.js').Language;
      readonly minimumDiscountPercent: number;
      readonly storeCountryCode: StoreCountryCode;
      readonly capturedAt: string;
    }
  | { readonly status: 'unavailable'; readonly errorCode: string }
  | {
      readonly status: 'failed';
      readonly errorCode: 'PERSISTENCE_ERROR' | 'INTERNAL_ERROR';
    };

export interface CheckServiceOptions {
  readonly cooldownMs?: number;
  readonly now?: () => Date;
}

export interface CheckRunOptions {
  readonly baseline?: boolean;
  readonly bypassCooldown?: boolean;
}

const defaultCooldownMs = 5 * 60 * 1000;

export class CheckService {
  private readonly persistenceQueue = new PersistenceWorkQueue();
  private readonly runningUsers = new Set<string>();
  private readonly cooldownMs: number;
  private readonly now: () => Date;

  public constructor(
    private readonly userConfigRepository: UserConfigRepository,
    private readonly checkStateRepository: CheckStateRepository,
    private readonly wishlistStateRepository: WishlistStateRepository,
    private readonly steamClient: Pick<SteamClient, 'getWishlistWithErrors'>,
    private readonly coordinator = new UserOperationCoordinator(),
    options: CheckServiceOptions = {},
  ) {
    this.cooldownMs = options.cooldownMs ?? defaultCooldownMs;
    this.now = options.now ?? (() => new Date());

    if (!Number.isSafeInteger(this.cooldownMs) || this.cooldownMs < 0) {
      throw new Error('Check cooldown must be a non-negative safe integer');
    }
  }

  public async check(
    discordUserId: string,
    source: 'manual' | 'automatic' = 'manual',
    runOptions: CheckRunOptions = {},
  ): Promise<CheckResult> {
    if (this.runningUsers.has(discordUserId)) {
      return { status: 'already-running' };
    }

    this.runningUsers.add(discordUserId);
    try {
      return await this.coordinator.runExclusive(discordUserId, () =>
        this.checkExclusive(discordUserId, source, runOptions),
      );
    } finally {
      this.runningUsers.delete(discordUserId);
    }
  }

  public checkWithinUserOperation(
    discordUserId: string,
    source: 'manual' | 'automatic' = 'manual',
    runOptions: CheckRunOptions = {},
  ): Promise<CheckResult> {
    return this.checkExclusive(discordUserId, source, runOptions);
  }

  /** Game details from the last stored read, which survives a restart. */
  private knownDetails(config: UserConfig): ReadonlyMap<number, KnownGameDetails> {
    try {
      const snapshot = this.wishlistStateRepository.assistant.snapshot(config);
      const sameLanguage = snapshot?.language === config.language;
      return new Map(snapshot?.items.map(({ appId, name, headerImageUrl, storeFacts }) => [appId, {
        name,
        ...(headerImageUrl ? { headerImageUrl } : {}),
        // The review summary is text in the snapshot's language.
        ...(storeFacts && sameLanguage ? { storeFacts } : {}),
      }]));
    } catch (_error: unknown) {
      // Optional context: an unreadable snapshot must not fail the check.
      return new Map();
    }
  }

  private async checkExclusive(
    discordUserId: string,
    source: 'manual' | 'automatic',
    runOptions: CheckRunOptions,
  ): Promise<CheckResult> {
    let config;
    try {
      config = this.userConfigRepository.findByDiscordUserId(discordUserId);
    } catch (_error: unknown) {
      return { status: 'failed', errorCode: 'PERSISTENCE_ERROR' };
    }

    if (!config) {
      return { status: 'not-configured' };
    }
    if (source === 'automatic' && !config.enabled) {
      return { status: 'disabled' };
    }

    const now = this.now();
    try {
      const previousCheck = this.checkStateRepository.findByDiscordUserId(discordUserId);
      const previousCompletedAt = previousCheck?.lastCompletedAt
        ? new Date(previousCheck.lastCompletedAt).getTime()
        : Number.NaN;
      const elapsed = now.getTime() - previousCompletedAt;
      if (
        !runOptions.bypassCooldown
        && this.cooldownMs > 0
        && Number.isFinite(elapsed)
        // A check "completed in the future" means the clock moved back; it must
        // not hold every automatic check off until the clock catches up.
        && elapsed >= 0
        && elapsed < this.cooldownMs
      ) {
        return {
          status: 'cooldown',
          retryAfterSeconds: Math.max(1, Math.ceil((this.cooldownMs - elapsed) / 1000)),
        };
      }
    } catch (_error: unknown) {
      return { status: 'failed', errorCode: 'PERSISTENCE_ERROR' };
    }

    const startedAt = now.toISOString();
    let steamResult;

    try {
      steamResult = await this.steamClient.getWishlistWithErrors(
        config.steamId64,
        config.storeCountryCode,
        config.language,
        () => this.knownDetails(config),
      );
    } catch (error: unknown) {
      const completedAt = this.now().toISOString();
      if (!(error instanceof SteamWishlistError)) {
        try {
          this.checkStateRepository.markFailed(
            discordUserId,
            startedAt,
            completedAt,
            'INTERNAL_ERROR',
            config.configVersion,
          );
        } catch (_persistenceError: unknown) {
          return { status: 'failed', errorCode: 'PERSISTENCE_ERROR' };
        }

        return { status: 'failed', errorCode: 'INTERNAL_ERROR' };
      }

      const errorCode = error.code;
      if (errorCode === 'STEAM_CANCELLED') {
        return { status: 'unavailable', errorCode };
      }

      try {
        this.checkStateRepository.markUnavailable(
          discordUserId,
          startedAt,
          completedAt,
          errorCode,
          config.configVersion,
        );
      } catch (_persistenceError: unknown) {
        return { status: 'failed', errorCode: 'PERSISTENCE_ERROR' };
      }

      return { status: 'unavailable', errorCode };
    }

    try {
      const completedAt = this.now().toISOString();
      const failedItems = steamResult.errors.filter(isTransientItemError);
      const unavailableItems = steamResult.errors.filter((error) => !isTransientItemError(error));
      if (steamResult.items.length === 0 && failedItems.length > 0) {
        const errorCode = failedItems[0]?.code ?? 'STEAM_UPSTREAM_ERROR';
        await this.persistenceQueue.run(() => this.wishlistStateRepository.runInImmediateTransaction(() => {
          const failedAppIds = steamResult.errors.map((error) => error.appId);
          this.wishlistStateRepository.markObservationStatus(
            config,
            failedAppIds,
            'error',
            completedAt,
          );
          this.wishlistStateRepository.markMissingItemsInactive(config, failedAppIds, completedAt);
          this.checkStateRepository.markUnavailable(
            discordUserId,
            startedAt,
            completedAt,
            errorCode,
            config.configVersion,
          );
        }));
        return { status: 'unavailable', errorCode };
      }
      const knownItems = steamResult.items.filter((item) => !(
        item.price === null
        || item.onSale === null
        || (item.onSale && item.price.currency === null)
      ));
      const unknownAppIds = steamResult.items
        .filter((item) => !knownItems.includes(item))
        .map((item) => item.appId);
      // Unreleased games have no price by design; they are not an incomplete check.
      const upcomingCount = steamResult.items.filter((item) => !knownItems.includes(item) && item.upcoming).length;
      const unknownPriceCount = unknownAppIds.length - upcomingCount;
      const seenAppIds = [
        ...steamResult.items.map((item) => item.appId),
        ...steamResult.errors.map((error) => error.appId),
      ];
      const notificationCandidates = await this.persistenceQueue.run(() => this.wishlistStateRepository.runInImmediateTransaction(() => {
        this.wishlistStateRepository.assistant.saveSnapshot(config, steamResult, completedAt);
        const candidates: NotificationCandidate[] = [];
        for (const item of knownItems) {
          const saleKey = item.onSale ? createSaleKey(item.price!) : null;
          const observation = this.wishlistStateRepository.recordObservation(config, {
            item,
            saleKey,
            observedAt: item.priceObservedAt ?? completedAt,
          }, { baseline: runOptions.baseline });
          if (observation.notificationCandidate) {
            candidates.push(observation.notificationCandidate);
          }
        }
        this.wishlistStateRepository.markObservationStatus(
          config,
          unknownAppIds,
          'unknown',
          completedAt,
        );
        this.wishlistStateRepository.markObservationStatus(
          config,
          steamResult.errors.map((error) => error.appId),
          'error',
          completedAt,
        );
        this.wishlistStateRepository.markMissingItemsInactive(config, seenAppIds, completedAt);
        this.checkStateRepository.markSuccess(
          discordUserId,
          startedAt,
          completedAt,
          config.configVersion,
          {
            checkedCount: steamResult.items.length,
            onSaleCount: steamResult.items.filter((item) => item.onSale === true).length,
            freeCount: steamResult.items.filter((item) => item.price?.isFree === true).length,
            unknownPriceCount,
            failedItemCount: failedItems.length,
          },
        );
        return candidates;
      }));

      return {
        status: 'success',
        checkedCount: steamResult.items.length,
        notificationCandidates,
        failedItems,
        unavailableItems,
        unknownPriceCount,
        upcomingCount,
        wishlistItems: steamResult.items,
        steamId64: config.steamId64,
        language: config.language,
        minimumDiscountPercent: config.minimumDiscountPercent,
        storeCountryCode: config.storeCountryCode,
        capturedAt: completedAt,
      };
    } catch (_error: unknown) {
      try {
        this.checkStateRepository.markFailed(
          discordUserId,
          startedAt,
          this.now().toISOString(),
          'PERSISTENCE_ERROR',
          config.configVersion,
        );
      } catch (_markError: unknown) {
        // The original persistence error remains the authoritative result.
      }

      return { status: 'failed', errorCode: 'PERSISTENCE_ERROR' };
    }
  }
}
