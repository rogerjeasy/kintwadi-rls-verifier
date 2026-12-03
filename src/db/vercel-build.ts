/**
 * Vercel's build command (vercel.json → `npm run build:vercel`). For production deployments only:
 *   1. apply pending database migrations;
 *   2. check, using the app's own connection, that it can use the AI limits;
 *   3. print non-secret config checks.
 * Then it builds the app. If 1 or 2 fails, the build stops and the current version stays live.
 *
 * Migrations run while the OLD version is still live, so they must work with both versions
 * (add first; remove in a later release).
 */
import { spawnSync } from 'node:child_process';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { describeConfig, migrationPlan } from '@/lib/deploy/config';

// Any fixed number: it makes simultaneous deployments take turns.
const DEPLOY_LOCK = 720_305_100;

// Aurora can take a while to wake from auto-pause.
const connect = (url: string) =>
  postgres(url, { prepare: false, max: 1, connect_timeout: 60, onnotice: () => {} });

async function applyMigrations(url: string): Promise<void> {
  const client = connect(url);
  try {
    // Fail instead of hanging if another session holds a lock.
    await client`select set_config('lock_timeout', '60s', false)`;
    await client`select pg_advisory_lock(${DEPLOY_LOCK}::bigint)`;
    await migrate(drizzle(client), { migrationsFolder: './drizzle' });
  } finally {
    await client.end({ timeout: 5 }); // also releases the lock
  }
}

/** Uses DATABASE_URL, so it also catches the two URLs pointing at different databases. */
async function checkAppAccess(url: string): Promise<void> {
  const client = connect(url);
  try {
    const [row] = await client<{ ok: boolean }[]>`
      select has_function_privilege('public.consume_ai_usage(text[], integer[])', 'execute')
         and has_table_privilege('public.ai_usage_unlock', 'select') as ok`;
    if (!row?.ok) throw new Error('The app database role cannot use the AI limits.');
  } finally {
    await client.end({ timeout: 5 });
  }
}

async function main(): Promise<void> {
  if (migrationPlan(process.env) === 'run') {
    console.info('[deploy] applying database migrations…');
    await applyMigrations(process.env.MIGRATION_DATABASE_URL!);
    await checkAppAccess(process.env.DATABASE_URL!);
    console.info('[deploy] database is up to date and the app can use it');

    const config = describeConfig(process.env);
    console.info(`[deploy] email service: ${config.email}`);
    console.info('[deploy] infra/terraform.tfvars must contain:');
    for (const line of config.terraform) console.info(`[deploy]   ${line}`);
    for (const warning of config.warnings) console.warn(`[deploy] WARNING: ${warning}`);
  } else {
    console.info('[deploy] not a production deployment: database left unchanged');
  }

  const build = spawnSync('npm', ['run', 'build'], { stdio: 'inherit' });
  process.exitCode = build.status ?? 1;
}

main().catch((err: unknown) => {
  // Database errors can include SQL or connection details, so log only their code or name.
  const e = err as { code?: string; name?: string; message?: string; cause?: { code?: string } };
  const code = e?.code ?? e?.cause?.code;
  const ownMessage = /^(MIGRATION_DATABASE_URL|DATABASE_URL|The app database role)/.test(e?.message ?? '');
  console.error(`[deploy] stopped, the current version stays live: ${ownMessage ? e.message : (code ?? e?.name ?? 'error')}`);
  process.exitCode = 1;
});
