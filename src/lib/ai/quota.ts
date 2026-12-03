/**
 * 🔒 The gate in front of every user-triggered Bedrock call (see AGENTS.md §7).
 */
import 'server-only';
import { headers } from 'next/headers';
import { withUserContext } from '@/db/rls';
import { serverLog } from '@/lib/log';
import { reserveIndexingInTx, reserveInTx } from './reserve';
import type { AiBlock } from './types';

/**
 * Count one AI request for the signed-in user. Returns null when allowed, or why it was refused.
 *
 * Call this inside the action's try block, right before the first Bedrock call. It throws if the
 * limit can't be checked, and the action must then refuse the request. A counted request isn't
 * refunded if the model call fails: Bedrock may already have billed it.
 *
 * `userId` must come from `requireSession()`, never from the client.
 */
export async function reserveAiCall(userId: string, feature: 'ask' | 'digest' | 'translate'): Promise<AiBlock | null> {
  const forwardedFor = (await headers()).get('x-forwarded-for');
  const block = await withUserContext(userId, (tx) => reserveInTx(tx, userId, forwardedFor));
  if (block) serverLog('ai', 'reserve', 'failure', { actor: userId, feature, reason: block.reason });
  else serverLog('ai', 'reserve', 'success', { actor: userId, feature });
  return block;
}

/**
 * Count one post or document before embedding it. False means skip indexing. Throws if the limit
 * can't be checked, and the caller must then skip it too. Works inside `after()` in server actions.
 */
export async function reserveIndexing(userId: string): Promise<boolean> {
  const forwardedFor = (await headers()).get('x-forwarded-for');
  const allowed = await withUserContext(userId, (tx) => reserveIndexingInTx(tx, userId, forwardedFor));
  if (!allowed) serverLog('ai', 'reserveIndexing', 'failure', { actor: userId, reason: 'index_limit' });
  return allowed;
}
