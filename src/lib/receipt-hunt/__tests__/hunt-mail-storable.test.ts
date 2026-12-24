/**
 * A receipt in a mail that holds a character the database refuses, from the
 * mailbox search to the inbox row: the hunt and the filing run as they do in
 * production, over a database that refuses such a row as Postgres does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { MailCandidate } from '@/lib/mail-search/service'

const { mockSearch, mockFetchAttachment } = vi.hoisted(() => ({ mockSearch: vi.fn(), mockFetchAttachment: vi.fn() }))
vi.mock('@/lib/mail-search/service', () => ({
  getMailSearchService: () => ({
    isConfigured: () => true,
    search: mockSearch,
    fetchAttachment: mockFetchAttachment,
    searchFailureCount: () => 0,
    releaseCache: vi.fn(),
  }),
}))
vi.mock('../mail-intelligence', () => ({ extractMailDocuments: vi.fn() }))
vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: vi.fn(async () => ({ id: 'doc-1', mime_type: 'application/pdf' })) }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn() }))
vi.mock('@/lib/intake/arrivals', () => ({ recordArrival: vi.fn(async () => null), linkArrivalOutputs: vi.fn() }))
vi.mock('@/lib/operations/inbox-sort', () => ({ sortInboxItem: vi.fn() }))

import { huntCompany } from '../hunt'
import { extractMailDocuments } from '../mail-intelligence'

const HIT: MailCandidate = {
  connectionId: 'conn-1',
  mailbox: 'ekonomi@company.example',
  provider: 'gmail',
  messageId: 'msg-1',
  subject: 'Ditt kvitto',
  from: 'Butiken <kvitto@butik.example>',
  receivedAt: '2026-05-02T10:00:00Z',
  attachmentIds: ['att-0', 'att-1'],
  attachmentNames: ['villkor.pdf', 'kvitto.pdf'],
  bodyIsReceipt: false,
}

/** The books of a company with one purchase to find the receipt of. */
function world() {
  const items: Record<string, unknown>[] = []
  const mock = createRowsMockSupabase(
    {
      open_bank_rows: [
        { id: 'tx-1', company_id: 'co-1', date: '2026-05-02', description: 'BUTIKEN', merchant_name: null, amount: -100, currency: 'SEK', amount_sek: -100, exchange_rate: null },
      ],
      company_members: [{ company_id: 'co-1', user_id: 'user-1', role: 'owner' }],
      invoice_inbox_items: items,
      document_attachments: [],
      pending_operations: [],
    },
    [],
    {
      answerWrite: ({ table, row }) =>
        table === 'invoice_inbox_items' && /\\u(0000|d[89a-f])/.test(JSON.stringify(row))
          ? { error: { code: '22P05', message: 'unsupported Unicode escape sequence' } }
          : undefined,
    },
  )
  return { client: mock.supabase as unknown as SupabaseClient, items }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-10T04:00:00Z') })
  mockFetchAttachment.mockResolvedValue({ filename: 'underlag.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.4 kvitto') })
  // The model names the file without the character, and no amount: the row then keeps the file's name as its identity.
  vi.mocked(extractMailDocuments).mockImplementation(async (mails) =>
    mails.flatMap((mail) =>
      mail.attachmentNames.includes('kvitto.pdf')
        ? [{ messageId: mail.messageId, attachmentName: 'kvitto.pdf', vendor: null, date: '2026-05-02', amount: null, currency: null }]
        : [],
    ),
  )
})

afterEach(() => {
  vi.useRealTimers()
})

describe('a hunted mail that holds a character the database refuses', () => {
  it.each([
    ['no field', {}, HIT.subject],
    ['the file name', { attachmentNames: ['villkor.pdf', 'kvitto\u0000.pdf'] }, HIT.subject],
    ['the sender', { from: 'Butiken\u0000 <kvitto@butik.example>' }, HIT.subject],
    ['the subject', { subject: 'Ditt kvitto \uD83D' }, 'Ditt kvitto \uFFFD'],
  ])('files its receipt when it is in %s', async (_field, held, subject) => {
    mockSearch.mockResolvedValue([{ ...HIT, ...held }])
    const { client, items } = world()

    const result = await huntCompany(client, 'co-1', 'run-1', { searchMail: true })

    expect(result.mail).toMatchObject({ withCandidates: 1, ingested: 1 })
    expect(mockFetchAttachment).toHaveBeenCalledWith('co-1', 'conn-1', 'msg-1', 'att-1')
    expect(items).toMatchObject([
      {
        source: 'mail_hunt',
        document_id: 'doc-1',
        email_from: HIT.from,
        email_subject: subject,
        channel_context: { mail_from: HIT.from, mail_subject: subject, receipt_identity: 'v1::file::msg-1::kvitto.pdf' },
      },
    ])
  })
})
