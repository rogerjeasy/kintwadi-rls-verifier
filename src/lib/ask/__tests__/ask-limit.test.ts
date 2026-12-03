/** A refused Ask request must never reach Bedrock: neither the embedding nor the Claude call. */
import { it, expect, vi, beforeEach } from 'vitest';

const reserveAiCall = vi.fn();
const askClaude = vi.fn();
const retrieveVectorContext = vi.fn();
vi.mock('@/lib/ai/quota', () => ({ reserveAiCall: (...a: unknown[]) => reserveAiCall(...a) }));
vi.mock('../bedrock', () => ({ isBedrockConfigured: () => true, askClaude: (...a: unknown[]) => askClaude(...a) }));
vi.mock('@/lib/rag/retrieval', () => ({ retrieveVectorContext: (...a: unknown[]) => retrieveVectorContext(...a) }));
vi.mock('../retrieval', () => ({ getCareContext: async () => ({ sources: [], contextText: '', recipientName: null }) }));
vi.mock('../conversations', () => ({ getConversation: async () => null }));
vi.mock('@/db/audit', () => ({ recordAuditEvent: vi.fn() }));
vi.mock('@/lib/log', () => ({ serverLog: vi.fn() }));
vi.mock('@/lib/circle/active-circle', () => ({ getActiveCircleId: async () => 'circle-1' }));
vi.mock('@/db/dal', () => ({
  requireSession: async () => ({ id: 'user-1' }),
  withAuthedDb: async () => [{ role: 'family' }],
}));

import { askKintwadi } from '../actions';

beforeEach(() => {
  vi.clearAllMocks();
  retrieveVectorContext.mockResolvedValue({ sources: [], contextText: '' });
  askClaude.mockResolvedValue('{"answer":"ok","sourceIds":[]}');
});

const BLOCK = { reason: 'account_limit', limit: 5, resetsAt: '2026-12-02T00:00:00.000Z' };

it('returns the block and makes no Bedrock call at the limit', async () => {
  reserveAiCall.mockResolvedValue(BLOCK);
  expect(await askKintwadi('How is Mum?')).toMatchObject({ ok: false, block: BLOCK });
  expect(retrieveVectorContext).not.toHaveBeenCalled();
  expect(askClaude).not.toHaveBeenCalled();
});

it('fails closed when the limit cannot be checked', async () => {
  reserveAiCall.mockRejectedValue(new Error('db down'));
  expect((await askKintwadi('How is Mum?')).ok).toBe(false);
  expect(retrieveVectorContext).not.toHaveBeenCalled();
  expect(askClaude).not.toHaveBeenCalled();
});

it('counts one call per question, for the signed-in user', async () => {
  reserveAiCall.mockResolvedValue(null);
  await askKintwadi('How is Mum?');
  expect(reserveAiCall).toHaveBeenCalledExactlyOnceWith('user-1', 'ask');
  expect(askClaude).toHaveBeenCalledOnce();
});

it('does not count an empty question', async () => {
  await askKintwadi('   ');
  expect(reserveAiCall).not.toHaveBeenCalled();
});
