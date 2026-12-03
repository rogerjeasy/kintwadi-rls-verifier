/** Sign-in tokens stop working as soon as the account's session version changes. */
import { it, expect, vi } from 'vitest';
import { applySessionVersion } from '../session-version';

it('stamps the version read when the login was checked', async () => {
  expect(await applySessionVersion({ sub: 'u1' }, { id: 'u1', sessionVersion: 3 }, async () => 3)).toEqual({ sub: 'u1', sv: 3 });
});
it('refuses a sign-in if access was revoked after the login was checked', async () => {
  expect(await applySessionVersion({ sub: 'u1' }, { id: 'u1', sessionVersion: 3 }, async () => 4)).toBeNull();
});
it('refuses a sign-in that carries no version', async () => {
  expect(await applySessionVersion({ sub: 'u1' }, { id: 'u1' }, async () => 0)).toBeNull();
});
it('stamps the account that signed in, not one left over in the token', async () => {
  const read = vi.fn(async () => 1);
  await applySessionVersion({ sub: 'old' }, { id: 'new', sessionVersion: 1 }, read);
  expect(read).toHaveBeenCalledExactlyOnceWith('new');
});
it('keeps a token with the current version', async () => {
  expect(await applySessionVersion({ sub: 'u1', sv: 3 }, undefined, async () => 3)).toEqual({ sub: 'u1', sv: 3 });
});
it.each([
  ['an older version', { sub: 'u1', sv: 2 }, 3],
  ['no version (issued before this check existed)', { sub: 'u1' }, 0],
  ['a deleted account', { sub: 'u1', sv: 0 }, null],
  ['no user id', { sv: 0 }, 0],
])('rejects a token with %s', async (_name, token, current) => {
  expect(await applySessionVersion(token, undefined, async () => current)).toBeNull();
});
it('refuses sign-in when the account no longer exists', async () => {
  expect(await applySessionVersion({ sub: 'u1' }, { id: 'u1', sessionVersion: 0 }, async () => null)).toBeNull();
});
it('does not accept a token when the check fails', async () => {
  const fail = async () => {
    throw new Error('db down');
  };
  await expect(applySessionVersion({ sub: 'u1', sv: 0 }, undefined, fail)).rejects.toThrow();
});
