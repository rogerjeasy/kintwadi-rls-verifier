/**
 * RLS integration test — proves Aurora Row-Level Security ENFORCES tenant isolation and the
 * sensitivity tiers, at the database layer, exactly as the app relies on.
 *
 * This is the real guarantee behind Kintwadi's security story: not "the app checks a role" but
 * "the database refuses to return rows the caller may not see." It therefore needs a real Postgres
 * (with the `vector` extension). It self-SKIPS unless `TEST_DATABASE_URL` points at a THROWAWAY
 * database — the run will `DROP SCHEMA public CASCADE`, so never aim it at anything you value.
 *
 *   TEST_DATABASE_URL="postgresql://postgres:password@localhost:5432/kintwadi_test" npm test
 *
 * No AWS is used: embeddings are written as literal vectors, so nothing calls Bedrock.
 *
 * What it asserts (connected AS the least-privilege `carecircle_app` role, the same role the running
 * app uses, which is SUBJECT to the policies):
 *   1. No signed-in user  → 0 rows (fail-closed).
 *   2. Cross-tenant       → a member of circle A sees none of circle B's rows, and vice-versa.
 *   3. Sensitivity tiers  → for rag_chunk retrieval (the Ask Kintwadi vector store):
 *        • read_only      sees only `standard`
 *        • caregiver      sees `standard` + `sensitive`, never `restricted`
 *        • family/owner   see all three
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import {
  reserveIndexingInTx,
  reserveInTx,
  reserveNightlyCall,
  reserveVerificationEmail,
} from '@/lib/ai/reserve';
import {
  completePasswordReset,
  issuePasswordReset,
  replacePassword,
  resetAccessForNewEmail,
} from '@/lib/auth/account-access';
import { hashToken } from '@/lib/auth/tokens';
import { holdSession, revokeSessions } from '@/lib/auth/session-version';
import {
  confirmEmailFromOAuth,
  consumeEmailToken,
  issueEmailToken,
  readVerifiedAdmin,
} from '@/lib/auth/email-ownership';
import type { Tx } from '@/db/rls';

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const RUN = Boolean(ADMIN_URL);

const DRIZZLE_DIR = path.resolve(__dirname, '../../../drizzle');
const APP_ROLE = 'carecircle_app';
const APP_PASSWORD = randomUUID().replace(/-/g, ''); // generated per run, never committed
const EMBED_DIM = 1024;
// A webmail domain whose dot and +tag rules the quota code applies; the mailboxes are made up.
const GMAIL = 'gmail.com';

// A non-zero unit-ish vector literal (cosine distance is well-defined; we don't rely on ranking).
const VECTOR_LITERAL = `[${['1', ...Array(EMBED_DIM - 1).fill('0')].join(',')}]`;

/** Ids for the fixture so assertions can reference them. */
const ids = {
  circleA: randomUUID(),
  circleB: randomUUID(),
  userOwnerA: randomUUID(),
  userFamilyA: randomUUID(),
  userCaregiverA: randomUUID(),
  userReadonlyA: randomUUID(),
  userOwnerB: randomUUID(),
};

let admin: ReturnType<typeof postgres>;
let app: ReturnType<typeof postgres>;

/** Apply every drizzle/*.sql migration in order (split on drizzle's statement-breakpoint marker). */
async function applyMigrations(sqlClient: ReturnType<typeof postgres>) {
  const files = readdirSync(DRIZZLE_DIR)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
  for (const file of files) {
    const raw = readFileSync(path.join(DRIZZLE_DIR, file), 'utf8');
    for (const chunk of raw.split('--> statement-breakpoint')) {
      const stmt = chunk.trim();
      if (!stmt) continue;
      await sqlClient.unsafe(stmt);
    }
  }
}

/** Insert a rag_chunk in a circle with a given sensitivity. Admin connection bypasses RLS. */
async function insertChunk(circleId: string, sensitivity: 'standard' | 'sensitive' | 'restricted') {
  await admin.unsafe(
    `insert into rag_chunk
       (circle_id, source, source_id, sensitivity, title, chunk_index, chunk_count, content, embedding, source_created_at)
     values ($1, 'document', $2, $3, $4, 0, 1, $5, $6::vector, now())`,
    [circleId, randomUUID(), sensitivity, `${sensitivity} doc`, `content ${sensitivity}`, VECTOR_LITERAL],
  );
}

/** Run a query as a given signed-in user (RLS context), or with no user when userId is null. */
async function asUser<T>(userId: string | null, fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return app.begin(async (tx) => {
    await tx`select set_config('app.current_user_id', ${userId ?? ''}, true)`;
    return fn(tx);
  }) as Promise<T>;
}

/** The sensitivity tiers of rag_chunks the given user can SELECT, in a circle. */
async function visibleTiers(userId: string, circleId: string): Promise<string[]> {
  return asUser(userId, async (tx) => {
    const rows = await tx<{ sensitivity: string }[]>`
      select sensitivity from rag_chunk where circle_id = ${circleId} order by sensitivity`;
    return rows.map((r) => r.sensitivity).sort();
  });
}

beforeAll(async () => {
  if (!RUN) return;

  admin = postgres(ADMIN_URL!, { prepare: false, max: 1, onnotice: () => {} });

  // Clean slate (THROWAWAY database only).
  await admin.unsafe('drop schema if exists public cascade');
  await admin.unsafe('create schema public');

  await applyMigrations(admin);

  // Least-privilege app role + grants (mirrors src/db/setup-app-role.ts).
  await admin.unsafe(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
        CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}';
      ELSE
        ALTER ROLE ${APP_ROLE} WITH LOGIN PASSWORD '${APP_PASSWORD}';
      END IF;
    END $$;
  `);
  for (const stmt of [
    `GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE}`,
  ]) {
    await admin.unsafe(stmt);
  }

  // --- Seed (admin bypasses RLS) ---
  await admin.unsafe(
    `insert into "user" (id, email) values
      ($1,$2),($3,$4),($5,$6),($7,$8),($9,$10)`,
    [
      ids.userOwnerA, `owner-a-${ids.userOwnerA}@test.local`,
      ids.userFamilyA, `family-a-${ids.userFamilyA}@test.local`,
      ids.userCaregiverA, `caregiver-a-${ids.userCaregiverA}@test.local`,
      ids.userReadonlyA, `readonly-a-${ids.userReadonlyA}@test.local`,
      ids.userOwnerB, `owner-b-${ids.userOwnerB}@test.local`,
    ],
  );
  await admin.unsafe(`insert into care_circle (id, name) values ($1,'Circle A'),($2,'Circle B')`, [
    ids.circleA,
    ids.circleB,
  ]);
  await admin.unsafe(
    `insert into membership (circle_id, user_id, role, status) values
      ($1,$2,'owner','active'),
      ($1,$3,'family','active'),
      ($1,$4,'caregiver','active'),
      ($1,$5,'read_only','active'),
      ($6,$7,'owner','active')`,
    [ids.circleA, ids.userOwnerA, ids.userFamilyA, ids.userCaregiverA, ids.userReadonlyA, ids.circleB, ids.userOwnerB],
  );

  // Three tiers of rag_chunk in circle A; one standard chunk in circle B.
  await insertChunk(ids.circleA, 'standard');
  await insertChunk(ids.circleA, 'sensitive');
  await insertChunk(ids.circleA, 'restricted');
  await insertChunk(ids.circleB, 'standard');

  // A timeline event in each circle (for the cross-tenant assertion).
  await admin.unsafe(
    `insert into timeline_event (circle_id, event_type, summary) values
      ($1,'note','Circle A note'),($2,'note','Circle B note')`,
    [ids.circleA, ids.circleB],
  );

  // A health alert range in each circle (for the cross-tenant + manage-roles assertion).
  await admin.unsafe(
    `insert into health_alert_setting (circle_id, metric, enabled, min, max) values
      ($1,'hr',true,50,90),($2,'hr',true,55,95)`,
    [ids.circleA, ids.circleB],
  );

  // Connect AS the least-privilege role (subject to RLS).
  const appUrl = new URL(ADMIN_URL!);
  appUrl.username = APP_ROLE;
  appUrl.password = APP_PASSWORD;
  app = postgres(appUrl.toString(), { prepare: false, max: 1, onnotice: () => {} });
}, 60_000);

afterAll(async () => {
  await app?.end({ timeout: 5 });
  await admin?.end({ timeout: 5 });
});

describe.skipIf(!RUN)('Aurora RLS — DB-enforced tenant isolation', () => {
  it('returns NO rows when there is no signed-in user (fail-closed)', async () => {
    const chunks = await asUser(null, (tx) => tx`select count(*)::int as n from rag_chunk`);
    const events = await asUser(null, (tx) => tx`select count(*)::int as n from timeline_event`);
    expect(chunks[0].n).toBe(0);
    expect(events[0].n).toBe(0);
  });

  it('isolates tenants: circle A members see only circle A, circle B only circle B', async () => {
    // Owner A sees circle A's timeline event, not circle B's.
    const aEvents = await asUser(ids.userOwnerA, (tx) =>
      tx<{ summary: string }[]>`select summary from timeline_event`,
    );
    expect(aEvents.map((r) => r.summary)).toEqual(['Circle A note']);

    // Owner A sees circle A chunks, and ZERO rows scoped to circle B.
    const aSeesB = await asUser(ids.userOwnerA, (tx) =>
      tx<{ n: number }[]>`select count(*)::int as n from rag_chunk where circle_id = ${ids.circleB}`,
    );
    expect(aSeesB[0].n).toBe(0);

    // Owner B sees only circle B's event.
    const bEvents = await asUser(ids.userOwnerB, (tx) =>
      tx<{ summary: string }[]>`select summary from timeline_event`,
    );
    expect(bEvents.map((r) => r.summary)).toEqual(['Circle B note']);
  });

  it('enforces sensitivity tiers for rag_chunk retrieval (the Ask vector store)', async () => {
    // read-only relative: standard only.
    expect(await visibleTiers(ids.userReadonlyA, ids.circleA)).toEqual(['standard']);

    // caregiver: standard + sensitive, NEVER restricted.
    expect(await visibleTiers(ids.userCaregiverA, ids.circleA)).toEqual(['sensitive', 'standard']);

    // family + owner: all three tiers.
    expect(await visibleTiers(ids.userFamilyA, ids.circleA)).toEqual(['restricted', 'sensitive', 'standard']);
    expect(await visibleTiers(ids.userOwnerA, ids.circleA)).toEqual(['restricted', 'sensitive', 'standard']);
  });

  it('scopes health alert ranges per circle and limits edits to coordinators + family', async () => {
    // Tenant isolation: owner A sees exactly circle A's range.
    const aRows = await asUser(ids.userOwnerA, (tx) =>
      tx<{ circle_id: string; min: number }[]>`select circle_id, min from health_alert_setting`,
    );
    expect(aRows).toHaveLength(1);
    expect(aRows[0].circle_id).toBe(ids.circleA);

    // The caregiver may READ the ranges (they explain the status pills) but cannot edit them:
    // the manage policy's USING clause hides every row from their UPDATE, so 0 rows change.
    const updatedAsCaregiver = await asUser(ids.userCaregiverA, (tx) =>
      tx`update health_alert_setting set max = 200 where circle_id = ${ids.circleA}`,
    );
    expect(updatedAsCaregiver.count).toBe(0);

    // …and an INSERT is rejected outright by the WITH CHECK clause.
    await expect(
      asUser(ids.userCaregiverA, (tx) =>
        tx`insert into health_alert_setting (circle_id, metric, enabled, min, max)
           values (${ids.circleA}, 'glucose', true, 70, 140)`,
      ),
    ).rejects.toThrow();

    // A family member CAN edit (matches canManageAlertSettings + drizzle/0038).
    const updatedAsFamily = await asUser(ids.userFamilyA, (tx) =>
      tx`update health_alert_setting set max = 95 where circle_id = ${ids.circleA}`,
    );
    expect(updatedAsFamily.count).toBe(1);
  });

  it('scopes emergency-card share links per circle and limits create/revoke to coordinators', async () => {
    // Seed one live share link per circle (admin bypasses RLS).
    await admin.unsafe(
      `insert into emergency_card_share (circle_id, token, expires_at) values
        ($1, 'token-circle-a-${ids.circleA}', now() + interval '72 hours'),
        ($2, 'token-circle-b-${ids.circleB}', now() + interval '72 hours')`,
      [ids.circleA, ids.circleB],
    );

    // Tenant isolation: a circle A member sees only circle A's link.
    const aRows = await asUser(ids.userFamilyA, (tx) =>
      tx<{ circle_id: string }[]>`select circle_id from emergency_card_share`,
    );
    expect(aRows).toHaveLength(1);
    expect(aRows[0].circle_id).toBe(ids.circleA);

    // No session → no rows (fail-closed), so an anonymous caller can never enumerate tokens
    // through the app role; the public /e/<token> page goes through the privileged path instead.
    const anon = await asUser(null, (tx) => tx`select count(*)::int as n from emergency_card_share`);
    expect(anon[0].n).toBe(0);

    // A caregiver may SEE the link but cannot create one (WITH CHECK rejects the insert)…
    await expect(
      asUser(ids.userCaregiverA, (tx) =>
        tx`insert into emergency_card_share (circle_id, token, expires_at)
           values (${ids.circleA}, 'token-caregiver-attempt', now() + interval '1 hour')`,
      ),
    ).rejects.toThrow();

    // …nor revoke one (the manage policy hides every row from their UPDATE: 0 rows change).
    const revokedAsCaregiver = await asUser(ids.userCaregiverA, (tx) =>
      tx`update emergency_card_share set revoked_at = now() where circle_id = ${ids.circleA}`,
    );
    expect(revokedAsCaregiver.count).toBe(0);

    // The owner CAN revoke (matches the emergency-card MANAGE_ROLES + drizzle/0041).
    const revokedAsOwner = await asUser(ids.userOwnerA, (tx) =>
      tx`update emergency_card_share set revoked_at = now() where circle_id = ${ids.circleA}`,
    );
    expect(revokedAsOwner.count).toBe(1);
  });

  describe('AI usage limits', () => {
    const consume = async (buckets: string[], limits: number[], userId: string | null = ids.userOwnerA) => {
      const rows = await asUser(userId, (tx) =>
        tx<{ full: number }[]>`select consume_ai_usage(${buckets}::text[], ${limits}::int[]) as full`,
      );
      return rows[0].full;
    };
    const count = async (bucket: string) => {
      const [row] = await admin<{ count: number }[]>`select count from ai_usage_daily where bucket = ${bucket}`;
      return row?.count ?? 0;
    };

    it('allows exactly the limit, then names the full bucket', async () => {
      for (let i = 0; i < 5; i++) expect(await consume(['t1', 't1-app'], [5, 100])).toBe(0);
      expect(await consume(['t1', 't1-app'], [5, 100])).toBe(1);
      expect(await count('t1')).toBe(5);
      expect(await count('t1-app')).toBe(5); // a refused call must not use up the app's allowance
    });

    it('does not charge the account when the app-wide bucket is full', async () => {
      expect(await consume(['t2-a', 't2-app'], [5, 1])).toBe(0);
      expect(await consume(['t2-b', 't2-app'], [5, 1])).toBe(2);
      expect(await count('t2-b')).toBe(0);
    });

    it('refuses the very first call when a limit is 0', async () => {
      expect(await consume(['t3'], [0])).toBe(1);
      expect(await count('t3')).toBe(0);
    });

    it('never exceeds the limit under concurrent requests', async () => {
      const url = new URL(ADMIN_URL!);
      url.username = APP_ROLE;
      url.password = APP_PASSWORD;
      const pool = postgres(url.toString(), { prepare: false, max: 10, onnotice: () => {} });
      try {
        const results = await Promise.all(
          Array.from({ length: 30 }, async () => {
            const [r] = await pool<{ full: number }[]>`
              select consume_ai_usage(array['t4','t4-app'], array[5,100]) as full`;
            return r.full;
          }),
        );
        expect(results.filter((r) => r === 0)).toHaveLength(5);
        expect(await count('t4')).toBe(5);
        expect(await count('t4-app')).toBe(5);
      } finally {
        await pool.end({ timeout: 5 });
      }
    });

    it('starts again on a new UTC day', async () => {
      await admin`insert into ai_usage_daily (usage_date, bucket, count)
                  values ((now() at time zone 'utc')::date - 1, 't5', 5)`;
      expect(await consume(['t5'], [5])).toBe(0);
    });

    it('rejects mismatched or empty input instead of allowing the call', async () => {
      await expect(consume(['t6', 't6-app'], [5])).rejects.toThrow(/buckets and limits/);
      await expect(consume([], [])).rejects.toThrow(/buckets and limits/);
    });

    it('hides the counters from the app role, so it cannot reset them', async () => {
      await consume(['t7'], [5]);
      const rows = await asUser(ids.userOwnerA, (tx) => tx`select * from ai_usage_daily`);
      expect(rows).toHaveLength(0);
      const reset = await asUser(ids.userOwnerA, (tx) => tx`update ai_usage_daily set count = 0`);
      expect(reset.count).toBe(0);
      const wiped = await asUser(ids.userOwnerA, (tx) => tx`delete from ai_usage_daily`);
      expect(wiped.count).toBe(0);
      expect(await count('t7')).toBe(1);
    });

    it('lets a user read only their own unlock, and never grant one', async () => {
      await admin`insert into ai_usage_unlock (user_id, granted_by) values (${ids.userOwnerA}, 'staff')`;
      const own = await asUser(ids.userOwnerA, (tx) => tx`select user_id from ai_usage_unlock`);
      expect(own).toHaveLength(1);
      const other = await asUser(ids.userOwnerB, (tx) => tx`select user_id from ai_usage_unlock`);
      expect(other).toHaveLength(0);
      await expect(
        asUser(ids.userOwnerB, (tx) =>
          tx`insert into ai_usage_unlock (user_id, granted_by) values (${ids.userOwnerB}, 'me')`,
        ),
      ).rejects.toThrow();
    });
  });

  describe('reserveInTx — who may make an AI call', () => {
    const IP = '203.0.113.7';

    beforeEach(async () => {
      vi.stubEnv('AUTH_SECRET', 'test-only');
      vi.stubEnv('AI_DAILY_LIMIT_PER_ACCOUNT', '5');
      vi.stubEnv('AI_DAILY_LIMIT_APP', '50');
      vi.stubEnv('AI_DAILY_LIMIT_NIGHTLY', '2');
      vi.stubEnv('PLATFORM_ADMIN_EMAILS', '');
      await admin`delete from ai_usage_daily`;
      await admin`delete from ai_usage_unlock`;
    });
    afterEach(() => vi.unstubAllEnvs());

    async function newUser(email: string, verified = true): Promise<string> {
      const id = randomUUID();
      await admin`insert into "user" (id, email, email_verified) values (${id}, ${email}, ${verified ? new Date().toISOString() : null})`;
      return id;
    }
    /** Run through Drizzle as the app role with RLS context, exactly like withUserContext(). */
    const reserve = (userId: string, ip: string | null = IP) =>
      drizzle(app).transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.current_user_id', ${userId}, true)`);
        return reserveInTx(tx as unknown as Tx, userId, ip);
      });
    async function useUp(userId: string, ip: string | null = IP) {
      for (let i = 0; i < 5; i++) expect(await reserve(userId, ip)).toBeNull();
    }

    it('allows 5 calls, then blocks the 6th with the limit and reset time', async () => {
      const id = await newUser(`five-${randomUUID()}@example.org`);
      await useUp(id);
      const block = await reserve(id);
      expect(block).toMatchObject({ reason: 'account_limit', limit: 5 });
      expect(new Date(block!.resetsAt).getTime()).toBeGreaterThan(Date.now());
    });

    it('shares one allowance between aliases of the same mailbox', async () => {
      const tag = randomUUID().replaceAll('-', '');
      const first = await newUser(`${tag}@${GMAIL}`);
      const alias = await newUser(`${tag.slice(0, 4)}.${tag.slice(4)}+2@${GMAIL}`);
      await useUp(first);
      expect(await reserve(alias)).toMatchObject({ reason: 'account_limit' });
    });

    it('does not reset when an account is deleted and registered again', async () => {
      const email = `again-${randomUUID()}@example.org`;
      const first = await newUser(email);
      await useUp(first);
      await admin`delete from "user" where id = ${first}`;
      expect(await reserve(await newUser(email))).toMatchObject({ reason: 'account_limit' });
    });

    it('blocks an unconfirmed email without counting a call', async () => {
      const id = await newUser(`new-${randomUUID()}@example.org`, false);
      expect(await reserve(id)).toMatchObject({ reason: 'verify_email' });
      expect(await admin`select * from ai_usage_daily`).toHaveLength(0);
    });

    it('gives a new demo guest on the same network no extra calls', async () => {
      const one = await newUser(`guest-${randomUUID()}@guest.kintwadi.demo`, false);
      const two = await newUser(`guest-${randomUUID()}@guest.kintwadi.demo`, false);
      await useUp(one);
      expect(await reserve(two)).toMatchObject({ reason: 'demo_limit' });
      // …but a different visitor is unaffected, even on the very same demo account.
      expect(await reserve(one, '198.51.100.2')).toBeNull();
    });

    it('lifts the account limit, but not the app limit, for an unlocked account', async () => {
      vi.stubEnv('AI_DAILY_LIMIT_APP', '8');
      const id = await newUser(`vip-${randomUUID()}@example.org`, false);
      await admin`insert into ai_usage_unlock (user_id, granted_by) values (${id}, 'staff')`;
      for (let i = 0; i < 8; i++) expect(await reserve(id)).toBeNull();
      expect(await reserve(id)).toMatchObject({ reason: 'app_limit' });
    });

    it('ignores an unlock on a shared demo account', async () => {
      const id = await newUser(`guest-${randomUUID()}@guest.kintwadi.demo`, false);
      await admin`insert into ai_usage_unlock (user_id, granted_by) values (${id}, 'staff')`;
      await useUp(id);
      expect(await reserve(id)).toMatchObject({ reason: 'demo_limit' });
    });

    it('exempts platform staff only once their email is confirmed', async () => {
      const email = `staff-${randomUUID()}@company.com`;
      vi.stubEnv('PLATFORM_ADMIN_EMAILS', email);
      const id = await newUser(email, false);
      expect(await reserve(id)).toMatchObject({ reason: 'verify_email' });
      await admin`update "user" set email_verified = now() where id = ${id}`;
      for (let i = 0; i < 7; i++) expect(await reserve(id)).toBeNull();
    });

    it('rejects an unknown user instead of allowing the call', async () => {
      await expect(reserve(randomUUID())).rejects.toThrow();
    });

    it('limits confirmation emails per mailbox, even after re-registering or using an alias', async () => {
      const db = drizzle(app);
      for (let i = 0; i < 3; i++) expect(await reserveVerificationEmail(db, `victim@${GMAIL}`, `203.0.113.${i}`)).toBe(true);
      expect(await reserveVerificationEmail(db, `vic.tim+1@${GMAIL}`, '198.51.100.9')).toBe(false);
    });

    it('limits confirmation emails per network, and does not use up AI requests', async () => {
      const db = drizzle(app);
      for (let i = 0; i < 10; i++) expect(await reserveVerificationEmail(db, `n${i}@example.org`, IP)).toBe(true);
      expect(await reserveVerificationEmail(db, 'n-last@example.org', IP)).toBe(false);
      expect(await reserve(await newUser('n0@example.org'))).toBeNull();
    });

    it('limits indexing per account and app-wide, separately from AI requests', async () => {
      vi.stubEnv('AI_DAILY_LIMIT_INDEX_PER_ACCOUNT', '2');
      vi.stubEnv('AI_DAILY_LIMIT_INDEX_APP', '3');
      const index = (id: string) =>
        drizzle(app).transaction((tx) => reserveIndexingInTx(tx as unknown as Tx, id, IP));
      const a = await newUser(`ix-${randomUUID()}@example.org`);
      const b = await newUser(`ix-${randomUUID()}@example.org`);
      expect([await index(a), await index(a), await index(a)]).toEqual([true, true, false]);
      expect([await index(b), await index(b)]).toEqual([true, false]);
      await useUp(a);
    });

    it('caps nightly digest calls separately', async () => {
      const db = drizzle(admin);
      expect(await reserveNightlyCall(db)).toBe(true);
      expect(await reserveNightlyCall(db)).toBe(true);
      expect(await reserveNightlyCall(db)).toBe(false);
      expect(await reserve(await newUser(`day-${randomUUID()}@example.org`))).toBeNull();
    });
  });

  describe('email ownership', () => {
    // Identity tables have no RLS; the app role manages them directly, so test as that role.
    const identityDb = () => drizzle(app) as unknown as Tx;
    async function newUser(email: string) {
      const id = randomUUID();
      await admin`insert into "user" (id, email) values (${id}, ${email})`;
      return { id, email };
    }
    const isVerified = async (id: string) => {
      const [u] = await admin`select email_verified from "user" where id = ${id}`;
      return u.email_verified !== null;
    };
    afterEach(() => vi.unstubAllEnvs());

    it('confirms with a valid link, once, and stores only a hash', async () => {
      const u = await newUser(`v-${randomUUID()}@example.org`);
      const token = await issueEmailToken(identityDb(), u);
      expect(await admin`select 1 from verification_token where token = ${token}`).toHaveLength(0);
      expect(await consumeEmailToken(identityDb(), u.id, token)).toBe(true);
      expect(await isVerified(u.id)).toBe(true);
      expect(await consumeEmailToken(identityDb(), u.id, token)).toBe(false);
    });

    const sessionVersion = async (id: string) =>
      (await admin`select session_version from "user" where id = ${id}`)[0].session_version as number;
    const addOAuth = (id: string) =>
      admin`insert into account (user_id, type, provider, provider_account_id) values (${id}, 'oidc', 'google', ${randomUUID()})`;
    const oauthCount = async (id: string) => (await admin`select 1 from account where user_id = ${id}`).length;

    it('signs out everyone and removes earlier OAuth links when a password account is confirmed', async () => {
      const u = await newUser(`pre-${randomUUID()}@example.org`);
      await admin`update "user" set password_hash = 'x' where id = ${u.id}`;
      await addOAuth(u.id); // whoever registered the address first could have linked their own
      const before = await sessionVersion(u.id);
      const token = await issueEmailToken(identityDb(), u);
      expect(await consumeEmailToken(identityDb(), u.id, token)).toBe(true);
      expect(await sessionVersion(u.id)).toBe(before + 1);
      expect(await oauthCount(u.id)).toBe(0);
    });

    it('keeps the only sign-in method of an account created with OAuth', async () => {
      const u = await newUser(`oa-${randomUUID()}@example.org`);
      await addOAuth(u.id);
      const token = await issueEmailToken(identityDb(), u);
      await consumeEmailToken(identityDb(), u.id, token);
      expect(await oauthCount(u.id)).toBe(1);
    });

    it('does not sign anyone out for an invalid link', async () => {
      const u = await newUser(`bad-${randomUUID()}@example.org`);
      const before = await sessionVersion(u.id);
      expect(await consumeEmailToken(identityDb(), u.id, 'not-a-real-token')).toBe(false);
      expect(await sessionVersion(u.id)).toBe(before);
    });

    const addResetToken = (id: string) =>
      admin`insert into password_reset_token (id, user_id, token_hash, expires_at) values (${randomUUID()}, ${id}, 'h', now() + interval '1 hour')`;
    const resetTokens = async (id: string) =>
      (await admin`select 1 from password_reset_token where user_id = ${id}`).length;
    const passwordOf = async (id: string) =>
      (await admin`select password_hash from "user" where id = ${id}`)[0].password_hash as string | null;

    it('changing a password signs out every session and cancels reset links, but keeps Google/Apple', async () => {
      const u = await newUser(`cp-${randomUUID()}@example.org`);
      await admin`update "user" set password_hash = 'old' where id = ${u.id}`;
      await addOAuth(u.id);
      await addResetToken(u.id);
      const before = await sessionVersion(u.id);
      expect(await replacePassword(identityDb(), u.id, 'old', 'new')).toBe(true);
      expect(await passwordOf(u.id)).toBe('new');
      expect(await sessionVersion(u.id)).toBe(before + 1);
      expect(await resetTokens(u.id)).toBe(0);
      expect(await oauthCount(u.id)).toBe(1);
    });

    it('a password change cannot overwrite a reset that finished first', async () => {
      const u = await newUser(`cr-${randomUUID()}@example.org`);
      const resetHash = randomUUID(); // stands in for the hash a finished reset wrote
      await admin`update "user" set password_hash = ${resetHash} where id = ${u.id}`;
      const before = await sessionVersion(u.id);
      expect(await replacePassword(identityDb(), u.id, 'old', 'attacker')).toBe(false);
      expect(await passwordOf(u.id)).toBe(resetHash);
      expect(await sessionVersion(u.id)).toBe(before);
    });

    it('moving an account to a new email removes all of the previous access', async () => {
      const u = await newUser(`mv-${randomUUID()}@example.org`);
      await admin`update "user" set password_hash = 'old', email_verified = now() where id = ${u.id}`;
      await addOAuth(u.id);
      await addResetToken(u.id);
      const before = await sessionVersion(u.id);
      await resetAccessForNewEmail(identityDb(), u.id);
      expect(await passwordOf(u.id)).toBeNull();
      expect(await isVerified(u.id)).toBe(false);
      expect(await sessionVersion(u.id)).toBe(before + 1);
      expect(await resetTokens(u.id)).toBe(0);
      expect(await oauthCount(u.id)).toBe(0);
    });

    const inTx = <T>(fn: (tx: Tx) => Promise<T>) => identityDb().transaction((tx) => fn(tx as unknown as Tx));
    async function addDevice(userId: string, circleId: string) {
      const [m] = await admin`
        insert into membership (circle_id, user_id, role, status) values (${circleId}, ${userId}, 'family', 'active') returning id`;
      await admin`insert into push_subscription (circle_id, membership_id, endpoint, p256dh, auth)
                  values (${circleId}, ${m.id}, ${'https://push.example/' + randomUUID()}, 'k', 'a')`;
    }
    const devices = async (userId: string) =>
      (await admin`select 1 from push_subscription p join membership m on m.id = p.membership_id where m.user_id = ${userId}`).length;

    it('signing out everywhere stops push notifications in every circle, for that user only', async () => {
      const a = await newUser(`pa-${randomUUID()}@example.org`);
      const b = await newUser(`pb-${randomUUID()}@example.org`);
      await addDevice(a.id, ids.circleA);
      await addDevice(a.id, ids.circleB);
      await addDevice(b.id, ids.circleA);
      await inTx((tx) => revokeSessions(tx, a.id, { removeOAuth: false })); // as the app role, under RLS
      expect(await devices(a.id)).toBe(0);
      expect(await devices(b.id)).toBe(1);
    });

    it('moving an account to a new email stops push on the old devices, for that user only', async () => {
      const a = await newUser(`pm-${randomUUID()}@example.org`);
      const b = await newUser(`pn-${randomUUID()}@example.org`);
      await addDevice(a.id, ids.circleA);
      await addDevice(b.id, ids.circleA);
      // The admin console's connection bypasses RLS, so the delete itself must be limited to one user.
      await drizzle(admin).transaction((tx) => resetAccessForNewEmail(tx as unknown as Tx, a.id));
      expect(await devices(a.id)).toBe(0);
      expect(await devices(b.id)).toBe(1);
    });

    describe('push devices', () => {
      const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const membershipOf = async (userId: string) =>
        (await admin`select id from membership where user_id = ${userId}`)[0].id as string;
      const setMember = (id: string, status: 'active' | 'suspended') =>
        admin`update membership set status = ${status} where id = ${id}`;
      /** A second app-role connection, so two transactions can really overlap. */
      async function withSecondApp<T>(fn: (db: ReturnType<typeof drizzle>) => Promise<T>): Promise<T> {
        const url = new URL(ADMIN_URL!);
        url.username = APP_ROLE;
        url.password = APP_PASSWORD;
        const client = postgres(url.toString(), { prepare: false, max: 1, onnotice: () => {} });
        try {
          return await fn(drizzle(client));
        } finally {
          await client.end({ timeout: 5 });
        }
      }
      const addRow = (tx: Pick<Tx, 'execute'>, membershipId: string) =>
        tx.execute(sql`insert into push_subscription (circle_id, membership_id, endpoint, p256dh, auth)
                       values (${ids.circleA}, ${membershipId}, ${'https://push.example/' + randomUUID()}, 'k', 'a')`);
      /** The same steps as savePushSubscription(). */
      const subscribe = (db: ReturnType<typeof drizzle>, userId: string, membershipId: string, version: number, hold = 0) =>
        db.transaction(async (tx) => {
          await tx.execute(sql`select set_config('app.current_user_id', ${userId}, true)`);
          if (!(await holdSession(tx as unknown as Tx, userId, version))) return false;
          await addRow(tx as unknown as Tx, membershipId);
          if (hold) await pause(hold);
          return true;
        });

      it('signing out everywhere unlinks devices of a suspended member too', async () => {
        const u = await newUser(`ps-${randomUUID()}@example.org`);
        await addDevice(u.id, ids.circleA);
        const m = await membershipOf(u.id);
        // Link a device while suspended, as older data could have (skips the triggers).
        await admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`update membership set status = 'suspended' where id = ${m}`;
        });
        expect(await devices(u.id)).toBe(1);
        await inTx((tx) => revokeSessions(tx, u.id, { removeOAuth: false }));
        await setMember(m, 'active');
        expect(await devices(u.id)).toBe(0);
      });

      it('suspending or removing a member unlinks their devices in that circle only', async () => {
        const u = await newUser(`pr-${randomUUID()}@example.org`);
        const other = await newUser(`po-${randomUUID()}@example.org`);
        await addDevice(u.id, ids.circleA);
        await addDevice(u.id, ids.circleB);
        await addDevice(other.id, ids.circleA);
        await admin`update membership set status = 'suspended' where user_id = ${u.id} and circle_id = ${ids.circleA}`;
        expect(await devices(u.id)).toBe(1);
        await admin`update membership set deleted_at = now() where user_id = ${u.id} and circle_id = ${ids.circleB}`;
        expect(await devices(u.id)).toBe(0);
        expect(await devices(other.id)).toBe(1);
      });

      it('unrelated changes keep devices linked', async () => {
        const u = await newUser(`pk-${randomUUID()}@example.org`);
        await addDevice(u.id, ids.circleA);
        await admin`update "user" set name = 'New name' where id = ${u.id}`;
        await admin`update membership set role = 'caregiver' where user_id = ${u.id}`;
        expect(await devices(u.id)).toBe(1);
      });

      it('rejects linking a device for a suspended member', async () => {
        const u = await newUser(`px-${randomUUID()}@example.org`);
        await addDevice(u.id, ids.circleA);
        const m = await membershipOf(u.id);
        await setMember(m, 'suspended');
        await expect(addRow(drizzle(admin) as unknown as Tx, m)).rejects.toThrow();
        expect(await devices(u.id)).toBe(0);
      });

      it('a revoked session cannot link a device, whichever happens first', async () => {
        await withSecondApp(async (second) => {
          // Sign-out first, still uncommitted, while the old session tries to subscribe.
          const a = await newUser(`q1-${randomUUID()}@example.org`);
          await addDevice(a.id, ids.circleA);
          const am = await membershipOf(a.id);
          let sub!: Promise<boolean>;
          await inTx(async (tx) => {
            await revokeSessions(tx, a.id, { removeOAuth: false });
            sub = subscribe(second, a.id, am, 0);
            await pause(200);
          });
          expect(await sub).toBe(false);
          expect(await devices(a.id)).toBe(0);

          // Subscribe first, still uncommitted, while the sign-out starts.
          const b = await newUser(`q2-${randomUUID()}@example.org`);
          await addDevice(b.id, ids.circleA);
          const pending = subscribe(second, b.id, await membershipOf(b.id), 0, 300);
          await pause(100);
          await inTx((tx) => revokeSessions(tx, b.id, { removeOAuth: false }));
          expect(await pending).toBe(true);
          expect(await devices(b.id)).toBe(0);
        });
      });

      it('a suspension cannot leave a device linked, whichever happens first', async () => {
        await withSecondApp(async (second) => {
          const a = await newUser(`q3-${randomUUID()}@example.org`);
          await addDevice(a.id, ids.circleA);
          const am = await membershipOf(a.id);
          let sub!: Promise<unknown>;
          await admin.begin(async (tx) => {
            await tx`update membership set status = 'suspended' where id = ${am}`;
            sub = subscribe(second, a.id, am, 0).catch((e: unknown) => e);
            await pause(200);
          });
          expect(await sub).toBeInstanceOf(Error);
          expect(await devices(a.id)).toBe(0);

          const b = await newUser(`q4-${randomUUID()}@example.org`);
          await addDevice(b.id, ids.circleA);
          const bm = await membershipOf(b.id);
          const pending = subscribe(second, b.id, bm, 0, 300);
          await pause(100);
          await setMember(bm, 'suspended');
          expect(await pending).toBe(true);
          expect(await devices(b.id)).toBe(0);
        });
      });
    });

    describe('password reset links', () => {
      // The same steps, in the same order, as adminUpdateUser().
      const move = async (tx: Pick<Tx, 'execute'>, id: string, email: string) => {
        await tx.execute(sql`update "user" set email = ${email} where id = ${id}`);
        await resetAccessForNewEmail(tx as Tx, id);
      };
      const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

      it('works once, then sets the password and signs everyone out', async () => {
        const u = await newUser(`r1-${randomUUID()}@example.org`);
        const before = await sessionVersion(u.id);
        const token = await inTx((tx) => issuePasswordReset(tx, u.id, u.email));
        expect(token).not.toBeNull();
        expect(await inTx((tx) => completePasswordReset(tx, u.id, hashToken(token!), 'new'))).toBe(true);
        expect(await passwordOf(u.id)).toBe('new');
        expect(await sessionVersion(u.id)).toBe(before + 1);
        expect(await inTx((tx) => completePasswordReset(tx, u.id, hashToken(token!), 'again'))).toBe(false);
        expect(await passwordOf(u.id)).toBe('new');
      });

      it('rejects expired links and links for another account', async () => {
        const u = await newUser(`r2-${randomUUID()}@example.org`);
        const other = await newUser(`r3-${randomUUID()}@example.org`);
        const token = (await inTx((tx) => issuePasswordReset(tx, u.id, u.email)))!;
        expect(await inTx((tx) => completePasswordReset(tx, other.id, hashToken(token), 'x'))).toBe(false);
        await admin`update password_reset_token set expires_at = now() - interval '1 minute' where user_id = ${u.id}`;
        expect(await inTx((tx) => completePasswordReset(tx, u.id, hashToken(token), 'x'))).toBe(false);
        expect(await passwordOf(u.id)).toBeNull();
      });

      it('unlinks Google/Apple only when a password account was never confirmed', async () => {
        const run = async (password: string | null, verified: boolean) => {
          const u = await newUser(`r4-${randomUUID()}@example.org`);
          await admin`update "user" set password_hash = ${password}, email_verified = ${verified ? new Date().toISOString() : null} where id = ${u.id}`;
          await addOAuth(u.id);
          const token = (await inTx((tx) => issuePasswordReset(tx, u.id, u.email)))!;
          await inTx((tx) => completePasswordReset(tx, u.id, hashToken(token), 'new'));
          return oauthCount(u.id);
        };
        expect(await run('old', false)).toBe(0);
        expect(await run('old', true)).toBe(1);
        expect(await run(null, false)).toBe(1);
      });

      it('creates no link when the email change happens first', async () => {
        const u = await newUser(`r5-${randomUUID()}@example.org`);
        let request!: Promise<string | null>;
        await drizzle(admin).transaction(async (tx) => {
          await move(tx as unknown as Tx, u.id, `moved-${u.email}`); // not committed yet
          request = inTx((t) => issuePasswordReset(t, u.id, u.email)); // looked the account up earlier
          await pause(200);
        });
        expect(await request).toBeNull();
        expect(await resetTokens(u.id)).toBe(0);
      });

      it('cancels the link when the reset request happens first', async () => {
        const u = await newUser(`r6-${randomUUID()}@example.org`);
        let change!: Promise<unknown>;
        const token = await inTx(async (tx) => {
          const t = await issuePasswordReset(tx, u.id, u.email); // not committed yet
          change = drizzle(admin).transaction((atx) => move(atx as unknown as Tx, u.id, `moved-${u.email}`));
          await pause(200);
          return t;
        });
        await change;
        expect(await inTx((tx) => completePasswordReset(tx, u.id, hashToken(token!), 'attacker'))).toBe(false);
        expect(await passwordOf(u.id)).toBeNull();
      });
    });

    it('revokes only the given account', async () => {
      const a = await newUser(`ra-${randomUUID()}@example.org`);
      const b = await newUser(`rb-${randomUUID()}@example.org`);
      const [av, bv] = [await sessionVersion(a.id), await sessionVersion(b.id)];
      await revokeSessions(identityDb(), a.id, { removeOAuth: false });
      expect(await sessionVersion(a.id)).toBe(av + 1);
      expect(await sessionVersion(b.id)).toBe(bv);
    });

    it('rejects a link issued to another account', async () => {
      const a = await newUser(`a-${randomUUID()}@example.org`);
      const b = await newUser(`b-${randomUUID()}@example.org`);
      const token = await issueEmailToken(identityDb(), a);
      expect(await consumeEmailToken(identityDb(), b.id, token)).toBe(false);
      expect(await isVerified(b.id)).toBe(false);
    });

    it('rejects expired links, replaced links, and links for a previous email', async () => {
      const u = await newUser(`e-${randomUUID()}@example.org`);
      const replaced = await issueEmailToken(identityDb(), u);
      const expired = await issueEmailToken(identityDb(), u);
      expect(await consumeEmailToken(identityDb(), u.id, replaced)).toBe(false);
      await admin`update verification_token set expires = now() - interval '1 minute' where identifier like ${'%' + u.id + '%'}`;
      expect(await consumeEmailToken(identityDb(), u.id, expired)).toBe(false);

      const old = await issueEmailToken(identityDb(), u);
      await admin`update "user" set email = ${`new-${u.email}`} where id = ${u.id}`;
      expect(await consumeEmailToken(identityDb(), u.id, old)).toBe(false);
      expect(await isVerified(u.id)).toBe(false);
    });

    it('accepts an OAuth email only when it matches the account (linking a different one proves nothing)', async () => {
      const u = await newUser(`o-${randomUUID()}@example.org`);
      await confirmEmailFromOAuth(identityDb(), u.id, 'attacker@example.net');
      expect(await isVerified(u.id)).toBe(false);
      await confirmEmailFromOAuth(identityDb(), u.id, u.email);
      expect(await isVerified(u.id)).toBe(true);
    });

    it('grants platform admin only to an allowlisted account with a confirmed email', async () => {
      const staff = await newUser(`boss-${randomUUID()}@company.com`);
      const other = await newUser(`user-${randomUUID()}@company.com`);
      vi.stubEnv('PLATFORM_ADMIN_EMAILS', staff.email);
      expect(await readVerifiedAdmin(identityDb(), staff.id)).toBe(false); // someone registered it first
      await admin`update "user" set email_verified = now() where id in (${staff.id}, ${other.id})`;
      expect(await readVerifiedAdmin(identityDb(), staff.id)).toBe(true);
      expect(await readVerifiedAdmin(identityDb(), other.id)).toBe(false);
      expect(await readVerifiedAdmin(identityDb(), randomUUID())).toBe(false);
    });
  });

  it('a read-only member cannot retrieve a restricted chunk even by similarity ordering', async () => {
    const rows = await asUser(ids.userReadonlyA, (tx) =>
      tx<{ sensitivity: string }[]>`
        select sensitivity from rag_chunk
        where circle_id = ${ids.circleA}
        order by embedding <=> ${VECTOR_LITERAL}::vector
        limit 8`,
    );
    expect(rows.some((r) => r.sensitivity === 'restricted')).toBe(false);
    expect(rows.some((r) => r.sensitivity === 'sensitive')).toBe(false);
  });
});
