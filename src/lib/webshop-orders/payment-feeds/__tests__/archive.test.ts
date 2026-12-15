import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { intakeSourceFromUploadSource } from '@/lib/intake/sources'

const h = vi.hoisted(() => ({ upload: vi.fn(), arrival: vi.fn() }))
vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: (...args: unknown[]) => h.upload(...args) }))
vi.mock('@/lib/intake/arrivals', () => ({ recordDocumentArrival: (...args: unknown[]) => h.arrival(...args) }))

import { archivePaymentFeedPages } from '../archive'

const admin = { marker: 'admin' } as unknown as SupabaseClient
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
const input = (pages: string[]) => ({
  admin,
  companyId: 'company-1',
  userId: 'user-1',
  connectionId: 'conn-1',
  provider: 'examplepay',
  accountRef: 'acc/sek 1',
  pages,
  now: new Date('2026-12-14T10:00:00.000Z'),
  log: log as never,
})

type UploadCall = [SupabaseClient, string, string, { name: string; buffer: ArrayBuffer; type?: string }, Record<string, unknown>]

beforeEach(() => {
  vi.clearAllMocks()
  let n = 0
  h.upload.mockImplementation(async () => ({ id: `doc-${n++}` }))
  h.arrival.mockResolvedValue(null)
})

describe('archivePaymentFeedPages', () => {
  it('archives each page as a document of the company, once per content, and answers the ids in page order', async () => {
    const ids = await archivePaymentFeedPages(input(['{"page":1}', 'id;amount\n1;10']))
    expect(ids).toEqual(['doc-0', 'doc-1'])
    const calls = h.upload.mock.calls as unknown as UploadCall[]
    expect(calls.map((call) => [call[0], call[1], call[2]])).toEqual([
      [admin, 'user-1', 'company-1'],
      [admin, 'user-1', 'company-1'],
    ])
    expect(calls.map((call) => [call[3].name, call[3].type])).toEqual([
      ['payment-feed-response_conn-1_acc-sek-1_2026-12-14T10-00-00-000Z_p1.json', 'application/json'],
      ['payment-feed-response_conn-1_acc-sek-1_2026-12-14T10-00-00-000Z_p2.txt', undefined],
    ])
    expect(new TextDecoder().decode(calls[0][3].buffer)).toBe('{"page":1}')
    for (const call of calls) expect(call[4]).toEqual({ upload_source: 'api', dedupeByContent: true })
  })

  it("names its files so the archive reads as the feed's own door, not as a partner upload", async () => {
    await archivePaymentFeedPages(input(['{"page":1}', 'plain text page']))
    for (const call of h.upload.mock.calls as unknown as UploadCall[]) {
      expect(intakeSourceFromUploadSource('api', { fileName: call[3].name })).toBe('bank_feed')
    }
  })

  it('records how each archived page came in', async () => {
    await archivePaymentFeedPages(input(['{"page":1}']))
    expect(h.arrival).toHaveBeenCalledWith(admin, {
      companyId: 'company-1',
      source: 'bank_feed',
      documentId: 'doc-0',
      fetchedBy: { type: 'system', user_id: 'user-1', label: 'payment_feed' },
      sourceMeta: { feed: 'payment_feed', provider: 'examplepay', connection_id: 'conn-1', account_ref: 'acc/sek 1', page: 1 },
    })
  })

  it('never fails the read: a page that cannot be archived answers null, and a failed arrival keeps the document', async () => {
    h.upload.mockRejectedValueOnce(new Error('storage down'))
    h.arrival.mockRejectedValueOnce(new Error('arrival down'))
    const ids = await archivePaymentFeedPages(input(['{"page":1}', '{"page":2}']))
    expect(ids).toEqual([null, 'doc-0'])
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(log.warn).toHaveBeenCalledTimes(1)
    // No arrival for the page that has no document.
    expect(h.arrival).toHaveBeenCalledTimes(1)
  })
})
