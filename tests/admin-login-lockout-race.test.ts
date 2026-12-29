import { describe, expect, it } from 'vitest';
import { AdminSessions } from '../src/admin/admin-auth.js';
import { hashOwnerPassword, type OwnerCredentials } from '../src/admin/owner-credentials.js';

const password = 'correct-horse-battery';

async function sessions(): Promise<AdminSessions> {
  const stored: OwnerCredentials = { username: 'owner', passwordHash: await hashOwnerPassword(password) };
  return new AdminSessions('t'.repeat(40), Date.now, { read: () => stored, write: () => undefined });
}

describe('admin password lockout', () => {
  it('checks at most ten passwords when attempts arrive in parallel', async () => {
    const admin = await sessions();
    const attempts = Array.from({ length: 30 }, (_, index) =>
      admin.loginWithPassword('owner', index === 29 ? password : `wrong-password-${index}`));
    const statuses = (await Promise.all(attempts)).map((result) => result.status);
    expect(statuses.filter((status) => status === 'invalid')).toHaveLength(10);
    expect(statuses.filter((status) => status === 'locked')).toHaveLength(20);
    expect(statuses[29]).toBe('locked');
  });

  it('clears the count after a successful sign-in', async () => {
    const admin = await sessions();
    for (let index = 0; index < 9; index += 1) await admin.loginWithPassword('owner', `wrong-password-${index}`);
    expect((await admin.loginWithPassword('owner', password)).status).toBe('ok');
    expect((await admin.loginWithPassword('owner', 'wrong-password-again')).status).toBe('invalid');
  });
});
