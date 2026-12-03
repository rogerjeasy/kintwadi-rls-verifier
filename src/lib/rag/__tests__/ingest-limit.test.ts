/** Indexing a new post or document is a Bedrock cost, so it needs its own daily limit. */
import { it, expect, vi, beforeEach } from 'vitest';

const reserveIndexing = vi.fn();
const embedTexts = vi.fn();
const withUserContext = vi.fn();
vi.mock('@/lib/ai/quota', () => ({ reserveIndexing: (...a: unknown[]) => reserveIndexing(...a) }));
vi.mock('../embeddings', () => ({ embedTexts: (...a: unknown[]) => embedTexts(...a) }));
vi.mock('@/db/rls', () => ({ withUserContext: (...a: unknown[]) => withUserContext(...a) }));
vi.mock('@/lib/log', () => ({ serverLog: vi.fn() }));
vi.mock('@/lib/storage/s3', () => ({ getObjectBytes: async () => Buffer.from('some text') }));

import { ingestDocumentById, ingestTimelineById } from '../ingest';

const ACTOR = { userId: 'user-1', circleId: 'circle-1' };
const EVENT = { id: 'e1', circleId: 'circle-1', summary: 'Good day', payload: null, occurredAt: new Date() };
const DOC = { id: 'd1', circleId: 'circle-1', title: 'T', category: 'other', sensitivity: 'standard', s3Key: 'k', contentType: 'text/plain', fileName: 'a.txt', createdAt: new Date() };

beforeEach(() => {
  vi.resetAllMocks();
  embedTexts.mockResolvedValue([[0]]);
});

it('does not call Bedrock when the indexing limit is reached', async () => {
  reserveIndexing.mockResolvedValue(false);
  withUserContext.mockResolvedValueOnce(EVENT);
  await ingestTimelineById('e1', ACTOR);
  withUserContext.mockResolvedValueOnce(DOC);
  await ingestDocumentById('d1', ACTOR);
  expect(reserveIndexing).toHaveBeenCalledTimes(2);
  expect(embedTexts).not.toHaveBeenCalled();
});
it('does not call Bedrock when the limit cannot be checked', async () => {
  reserveIndexing.mockRejectedValue(new Error('db down'));
  withUserContext.mockResolvedValueOnce(EVENT);
  await ingestTimelineById('e1', ACTOR);
  expect(embedTexts).not.toHaveBeenCalled();
});
it('indexes when allowed', async () => {
  reserveIndexing.mockResolvedValue(true);
  withUserContext.mockResolvedValueOnce(EVENT);
  await ingestTimelineById('e1', ACTOR);
  expect(reserveIndexing).toHaveBeenCalledExactlyOnceWith('user-1');
  expect(embedTexts).toHaveBeenCalledOnce();
});
it('does not count files that cannot be indexed', async () => {
  withUserContext.mockResolvedValueOnce({ ...DOC, contentType: 'image/png', fileName: 'a.png' });
  await ingestDocumentById('d1', ACTOR);
  expect(reserveIndexing).not.toHaveBeenCalled();
});
