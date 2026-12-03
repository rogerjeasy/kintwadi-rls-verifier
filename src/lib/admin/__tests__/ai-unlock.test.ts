/** adminSetAiUnlock: staff-only, refuses shared demo accounts, audits in the same transaction. */
import { it, expect, vi, beforeEach } from 'vitest';
import { aiUsageUnlock, auditLog } from '@/db/schema';

const requirePlatformAdmin = vi.fn();
vi.mock('@/db/dal', () => ({ requirePlatformAdmin: () => requirePlatformAdmin() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/log', () => ({ serverLog: vi.fn(), maskEmail: () => '***' }));
vi.mock('@/lib/storage/s3', () => ({ deleteCirclePrefix: vi.fn() }));

let email = 'ana@example.org';
const inserted: { table: unknown; values: Record<string, unknown> }[] = [];
const deleted: unknown[] = [];
const tx = {
  select: () => ({
    from: () => ({
      where: () =>
        Object.assign(Promise.resolve([{ circleId: 'circle-1' }]), {
          limit: async () => (email ? [{ id: 'u-1', email }] : []),
        }),
    }),
  }),
  insert: (table: unknown) => ({
    values: (values: Record<string, unknown>) => {
      inserted.push({ table, values });
      return Object.assign(Promise.resolve(), { onConflictDoNothing: async () => undefined });
    },
  }),
  delete: (table: unknown) => ({
    where: async () => {
      deleted.push(table);
    },
  }),
};
vi.mock('@/db/admin-db', () => ({
  getPlatformDb: () => ({ transaction: (fn: (t: typeof tx) => unknown) => fn(tx) }),
}));

import { adminSetAiUnlock } from '../user-actions';

function form(unlocked: string) {
  const fd = new FormData();
  fd.set('userId', 'u-1');
  fd.set('unlocked', unlocked);
  return fd;
}

beforeEach(() => {
  email = 'ana@example.org';
  inserted.length = 0;
  deleted.length = 0;
  requirePlatformAdmin.mockReset().mockResolvedValue({ id: 'admin-1' });
});

it('unlocks an account and audits who did it', async () => {
  expect(await adminSetAiUnlock(form('true'))).toEqual({ ok: true });
  expect(inserted.find((i) => i.table === aiUsageUnlock)?.values).toEqual({ userId: 'u-1', grantedBy: 'admin-1' });
  expect(inserted.find((i) => i.table === auditLog)?.values).toMatchObject({ actorUserId: 'admin-1', circleId: 'circle-1' });
});

it('restores the limit and audits it', async () => {
  expect(await adminSetAiUnlock(form('false'))).toEqual({ ok: true });
  expect(deleted).toEqual([aiUsageUnlock]);
  expect(inserted.some((i) => i.table === auditLog)).toBe(true);
});

it('refuses shared demo accounts', async () => {
  email = 'maria@kintwadi.demo';
  expect((await adminSetAiUnlock(form('true'))).ok).toBe(false);
  expect(inserted).toHaveLength(0);
});

it('refuses invalid input and unknown users', async () => {
  expect((await adminSetAiUnlock(form('yes'))).ok).toBe(false);
  email = '';
  expect((await adminSetAiUnlock(form('true'))).ok).toBe(false);
  expect(inserted).toHaveLength(0);
});

it('does nothing for a non-admin', async () => {
  requirePlatformAdmin.mockRejectedValue(new Error('NEXT_REDIRECT'));
  await expect(adminSetAiUnlock(form('true'))).rejects.toThrow('NEXT_REDIRECT');
  expect(inserted).toHaveLength(0);
});
