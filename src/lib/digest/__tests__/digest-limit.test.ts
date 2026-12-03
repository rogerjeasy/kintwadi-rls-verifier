/** Digest generation and translation share the AI limit; saved translations are free. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const reserveAiCall = vi.fn();
const generateDigestForDate = vi.fn();
const translateNarrative = vi.fn();
const withAuthedDb = vi.fn();
vi.mock('@/lib/ai/quota', () => ({ reserveAiCall: (...a: unknown[]) => reserveAiCall(...a) }));
vi.mock('../generate', () => ({ generateDigestForDate: (...a: unknown[]) => generateDigestForDate(...a) }));
vi.mock('../translate', () => ({
  translateNarrative: (...a: unknown[]) => translateNarrative(...a),
  cacheDigestTranslation: vi.fn(),
  cachedTranslation: (t: Record<string, unknown> | null, lang: string) => t?.[lang] ?? null,
}));
vi.mock('../queries', () => ({ getDigestByDate: vi.fn(), getMyFeedback: vi.fn() }));
vi.mock('@/lib/ask/bedrock', () => ({ isBedrockConfigured: () => true }));
vi.mock('@/lib/log', () => ({ serverLog: vi.fn(), dbErrorCode: () => undefined }));
vi.mock('@/lib/circle/active-circle', () => ({ getActiveCircleId: async () => 'circle-1' }));
vi.mock('@/db/dal', () => ({
  requireSession: async () => ({ id: 'user-1' }),
  withAuthedDb: (...a: unknown[]) => withAuthedDb(...a),
}));

import { generateDigest, translateDigest } from '../actions';

const BLOCK = { reason: 'app_limit', limit: 5, resetsAt: '2026-12-02T00:00:00.000Z' };
const DIGEST_ID = '6f9619ff-8b86-4d01-b42d-00cf4fc964ff';
const TRANSLATION = { headline: 'Bonjour', paragraphs: ['Bien'] };

beforeEach(() => {
  vi.resetAllMocks();
  withAuthedDb.mockResolvedValueOnce([{ id: 'm-1', role: 'family' }]);
});

describe('generateDigest', () => {
  it('makes no model call when refused', async () => {
    reserveAiCall.mockResolvedValue(BLOCK);
    expect(await generateDigest('2026-12-01')).toMatchObject({ ok: false, block: BLOCK });
    expect(generateDigestForDate).not.toHaveBeenCalled();
  });
  it('fails closed when the limit cannot be checked', async () => {
    reserveAiCall.mockRejectedValue(new Error('db down'));
    expect((await generateDigest('2026-12-01')).ok).toBe(false);
    expect(generateDigestForDate).not.toHaveBeenCalled();
  });
});

describe('translateDigest', () => {
  const digestRow = (translations: unknown) =>
    withAuthedDb.mockResolvedValueOnce([{ id: DIGEST_ID, headline: 'Hi', paragraphs: ['Good'], translations }]);

  it('makes no model call when refused', async () => {
    digestRow(null);
    reserveAiCall.mockResolvedValue(BLOCK);
    expect(await translateDigest(DIGEST_ID, 'fr')).toMatchObject({ ok: false, block: BLOCK });
    expect(translateNarrative).not.toHaveBeenCalled();
  });
  it('does not count a saved translation', async () => {
    digestRow({ fr: TRANSLATION });
    expect(await translateDigest(DIGEST_ID, 'fr')).toEqual({ ok: true, translation: TRANSLATION });
    expect(reserveAiCall).not.toHaveBeenCalled();
  });
});
