import { describe, expect, it, vi } from 'vitest';
import { CheckService } from '../src/application/check-service.js';
import { createDatabase } from '../src/persistence/database.js';
import { CheckStateRepository } from '../src/persistence/check-state-repository.js';
import { UserConfigRepository } from '../src/persistence/user-config-repository.js';
import { WishlistStateRepository } from '../src/persistence/wishlist-state-repository.js';
import { SteamClient } from '../src/steam/steam-client.js';
import {
  jsonResponse,
  priceOverview,
  routeSteam,
  storeItem,
  storeItemsResponse,
  unpriced,
  wishlistResponse,
} from './helpers/steam-fakes.js';

const steamId = '76561198000000000';
const detailed = {
  reviews: { summary_filtered: { review_count: 10, percent_positive: 90, review_score_label: 'Çok Olumlu' } },
  best_purchase_option: { active_discounts: [{ discount_end_date: 1_900_000_000 }] },
};

/** A fake Steam whose details endpoint can go down while prices keep working. */
function fakeSteam(appIds: readonly number[] = [10]) {
  const state = {
    detailsDown: false,
    price: priceOverview('TRY', 1_000, 1_000, 0) as Record<string, unknown>,
    details: detailed as Record<string, unknown>,
  };
  const fetchImpl = routeSteam({
    wishlist: () => wishlistResponse(appIds),
    items: (ids) => state.detailsDown
      ? jsonResponse({}, 503)
      : storeItemsResponse(ids.map((id) => storeItem(id, state.details))),
    prices: (ids) => jsonResponse(Object.fromEntries(ids.map((id) => [id, state.price]))),
  });
  return { state, fetchImpl };
}

describe('Steam returns a price but not the game details', () => {
  it('keeps the price with the name of the earlier read and drops the old sale end', async () => {
    const { state, fetchImpl } = fakeSteam();
    const client = new SteamClient({ fetchImpl, cacheTtlMs: 0, metadataCacheTtlMs: 0 });
    const before = await client.getWishlistWithErrors(steamId, 'TR', 'tr');
    expect(before.items[0].storeFacts?.saleEndsAt).toBeDefined();
    expect(before.items[0].detailsStale).toBeUndefined();

    state.detailsDown = true;
    state.price = priceOverview('TRY', 1_000, 250, 75);
    const loadKnownDetails = vi.fn(() => new Map());
    const result = await client.getWishlistWithErrors(steamId, 'TR', 'tr', loadKnownDetails);

    expect(result.errors).toEqual([]);
    expect(result.items[0]).toMatchObject({
      appId: 10, name: 'Game 10', onSale: true, detailsStale: true,
      price: { finalMinor: 250, discountPercent: 75 },
      storeFacts: { reviewLabel: 'Çok Olumlu' },
    });
    expect(result.items[0].storeFacts).not.toHaveProperty('saleEndsAt');
    expect(loadKnownDetails).not.toHaveBeenCalled();
  });

  it('still reports a game whose name was never read, and one without a price', async () => {
    const { state, fetchImpl } = fakeSteam([10, 20]);
    state.detailsDown = true;
    state.price = priceOverview('TRY', 1_000, 250, 75);
    const client = new SteamClient({ fetchImpl, cacheTtlMs: 0 });
    const known = vi.fn(() => new Map([[10, { name: 'Bilinen' }]]));

    const priced = await client.getWishlistWithErrors(steamId, 'TR', 'tr', known);
    expect(priced.items.map(({ appId, name }) => ({ appId, name }))).toEqual([{ appId: 10, name: 'Bilinen' }]);
    expect(priced.errors).toEqual([{ appId: 20, code: 'STEAM_UPSTREAM_ERROR' }]);
    expect(known).toHaveBeenCalledTimes(1);

    state.price = unpriced;
    const withoutPrice = await client.getWishlistWithErrors(steamId, 'TR', 'tr', known);
    expect(withoutPrice.items).toEqual([]);
    expect(withoutPrice.errors).toHaveLength(2);
  });

  it('does not bring back a game Steam says is removed or not sold in the region', async () => {
    const { state, fetchImpl } = fakeSteam();
    state.price = priceOverview('TRY', 1_000, 250, 75);
    const client = new SteamClient({ fetchImpl, cacheTtlMs: 0, metadataCacheTtlMs: 0 });
    const known = () => new Map([[10, { name: 'Bilinen' }]]);
    for (const [details, code] of [
      [{ success: 15 }, 'STEAM_APP_NOT_FOUND'],
      [{ success: 15, unvailable_for_country_restriction: true }, 'STEAM_APP_REGION_UNAVAILABLE'],
    ] as const) {
      state.details = details;
      await expect(client.getWishlistWithErrors(steamId, 'TR', 'tr', known))
        .resolves.toEqual({ items: [], errors: [{ appId: 10, code }] });
    }
  });

  it('creates the sale alert after a restart, once, using the stored wishlist', async () => {
    const { state, fetchImpl } = fakeSteam();
    const database = createDatabase(':memory:');
    const users = new UserConfigRepository(database);
    const wishlist = new WishlistStateRepository(database);
    users.upsert('discord-user', steamId, 'tr', 'TR', '2026-08-21T00:00:00.000Z');
    // A new client has an empty memory cache, as after a restart.
    const check = () => new CheckService(
      users, new CheckStateRepository(database), wishlist,
      new SteamClient({ fetchImpl }), undefined, { cooldownMs: 0 },
    ).check('discord-user', 'automatic');

    await expect(check()).resolves.toMatchObject({ status: 'success', notificationCandidates: [] });
    state.detailsDown = true;
    state.price = priceOverview('TRY', 1_000, 250, 75);
    await expect(check()).resolves.toMatchObject({
      status: 'success', failedItems: [],
      notificationCandidates: [{ appId: 10, gameName: 'Game 10', finalPriceMinor: 250 }],
    });
    // The stored wishlist keeps the name through a longer outage, without a second alert.
    await expect(check()).resolves.toMatchObject({ status: 'success', notificationCandidates: [] });
    state.detailsDown = false;
    await expect(check()).resolves.toMatchObject({ status: 'success', notificationCandidates: [] });
    expect(wishlist.countNotificationCandidates('discord-user')).toBe(1);
    database.close();
  });

  it('ignores an unreadable stored wishlist instead of failing the check', async () => {
    const { state, fetchImpl } = fakeSteam();
    const database = createDatabase(':memory:');
    const users = new UserConfigRepository(database);
    const wishlist = new WishlistStateRepository(database);
    users.upsert('discord-user', steamId, 'tr', 'TR', '2026-08-21T00:00:00.000Z');
    vi.spyOn(wishlist.assistant, 'snapshot').mockImplementation(() => { throw new Error('broken'); });
    state.detailsDown = true;
    state.price = priceOverview('TRY', 1_000, 250, 75);
    await expect(new CheckService(
      users, new CheckStateRepository(database), wishlist,
      new SteamClient({ fetchImpl }), undefined, { cooldownMs: 0 },
    ).check('discord-user')).resolves.toEqual({ status: 'unavailable', errorCode: 'STEAM_UPSTREAM_ERROR' });
    database.close();
  });
});
