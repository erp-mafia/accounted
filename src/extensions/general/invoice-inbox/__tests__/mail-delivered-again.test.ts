/**
 * A mail delivered again after a delivery that stored nothing of it, or not
 * all: fileReceivedMail, the pipeline and the archive run as they do in
 * production, over a database held as rows that refuses what the test says.
 * However many deliveries it takes, one receipt is one document and one
 * inbox row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase } from '@/tests/helpers'

const holder = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => holder.client }))
vi.mock('@/lib/documents/inbox-extraction/mirror-extraction', () => ({ mirrorExtractionToDocument: vi.fn() }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn().mockResolvedValue('event-id') }))
vi.mock('@/lib/entitlements/has-capability', () => ({ hasCapability: vi.fn().mockResolvedValue(false) }))
vi.mock('@/lib/rate-limits/inbox', () => ({ checkInboxUploadRateLimit: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/operations/inbox-bank-match', () => ({ proposeBankMatchForInboxItem: vi.fn() }))

import { fileReceivedMail } from '@/extensions/general/invoice-inbox/lib/file-received-mail'
import { hasCapability } from '@/lib/entitlements/has-capability'
import type { ReceivedMail, ReceivedMailAttachment, ReceivedMailDoor } from '@/lib/intake/received-mail'

type Row = Record<string, unknown>

const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const DOOR: ReceivedMailDoor = {
  arrivalSource: 'intake_email',
  fetchedBy: { type: 'webhook', label: 'resend-inbound' },
  historyActor: { type: 'system', id: 'resend-inbound' },
}
const RECEIPT =
  'Kvitto order 4711\nPremium, 12 manader 1 188,00 kr\nMoms 25% 237,60 kr\nTotalt 1 188,00 kr\n' +
  'Betalt med kort som slutar pa 1234 den 20 april 2026\nLeverantoren AB, Gatan 1, 111 11 Stockholm'

function mail(attachments: ReceivedMailAttachment[] = []): ReceivedMail {
  return {
    provider: 'resend',
    providerRef: 'em_1',
    from: 'Butiken <kvitto@butik.example>',
    to: ['anna@company.example'],
    subject: 'Ditt kvitto',
    messageId: '<m1@butik.example>',
    receivedAt: '2026-04-20T10:00:00Z',
    cc: [],
    replyTo: [],
    headers: null,
    text: RECEIPT,
    html: null,
    attachments,
    original: null,
  }
}

function part(id: string, filename: string, contentType: string, bytes: Uint8Array): ReceivedMailAttachment {
  return {
    id,
    filename,
    contentType,
    contentDisposition: 'attachment',
    contentId: null,
    size: bytes.byteLength,
    download: async () => ({ filename, contentType, buffer: bytes.slice().buffer as ArrayBuffer }),
  }
}

/** A type the inbox does not take: it leaves an error row. */
const zip = (id: string) => part(id, 'kvitton.zip', 'application/zip', new Uint8Array([80, 75, 3, 4]))
const PDF = new TextEncoder().encode('%PDF-1.4 kvitto')
const pdf = (id: string) => part(id, 'kvitto.pdf', 'application/pdf', PDF)
/** A forwarded mail with one file in it: its row is under the part's own key. */
const forwarded = (id: string, name: string, contentType: string, base64: string) =>
  part(
    id,
    'Vidarebefordrat.eml',
    'message/rfc822',
    new TextEncoder().encode(
      [
        'From: Butiken <kvitto@butik.example>',
        'Subject: Ditt kvitto',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="OUTER"',
        '',
        '--OUTER',
        `Content-Type: ${contentType}; name="${name}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${name}"`,
        '',
        base64,
        '--OUTER--',
        '',
      ].join('\r\n'),
    ),
  )
const forwardedZip = (id: string) => forwarded(id, 'kvitton.zip', 'application/zip', 'UEsDBA==')
const forwardedPdf = (id: string) => forwarded(id, 'kvitto.pdf', 'application/pdf', Buffer.from(PDF).toString('base64'))

/** The books of one company. `refuse` says which inbox rows the database does not take just now, `archiveDown` that no file is taken. */
function world() {
  const documents: Row[] = []
  const items: Row[] = []
  const state = { refuse: (_row: Row): boolean => false, archiveDown: false }
  const mock = createRowsMockSupabase(
    {
      document_attachments: documents,
      invoice_inbox_items: items,
      company_settings: [{ company_id: COMPANY, is_sandbox: false }],
      companies: [{ id: COMPANY, name: 'Bolaget' }],
      arrivals: [],
      arrival_outputs: [],
      processing_history: [],
      suppliers: [],
    },
    [],
    {
      answerWrite: ({ table, method, row }) =>
        table === 'invoice_inbox_items' && method === 'insert' && state.refuse(row as Row)
          ? { error: { code: '57014', message: 'canceling statement due to statement timeout' } }
          : undefined,
    },
  )
  const client = Object.assign(mock.supabase, {
    storage: {
      getBucket: async () => ({ data: { id: 'documents' } }),
      from: () => ({
        upload: async () => ({ error: state.archiveDown ? { message: 'Bad Gateway' } : null }),
        remove: async () => ({ error: null }),
      }),
    },
  })
  holder.client = client
  const deliver = (received: ReceivedMail, mayHandBack?: () => boolean) =>
    fileReceivedMail(client as unknown as SupabaseClient, {
      mail: received,
      dedupeKey: 'em_1',
      door: DOOR,
      targets: [{ companyId: COMPANY, userId: 'owner-1', inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false }],
      mayHandBack,
    })
  return { documents, items, state, deliver }
}

/** What waits in the Inkorg: the documents' rows and the error rows, by the part they are of (null is the mail's text). */
const inbox = (items: Row[]) => items.map((item) => [item.resend_attachment_id ?? null, item.status, item.document_id ?? null])

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-04-20T10:00:05Z') })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a mail delivered again', () => {
  it('whose text is the receipt becomes one document and one row, after deliveries the database took nothing of', async () => {
    const { documents, items, state, deliver } = world()

    state.refuse = () => true
    await expect(deliver(mail())).rejects.toThrow(/statement timeout/)
    vi.setSystemTime(new Date('2026-04-20T10:05:05Z'))
    await expect(deliver(mail())).rejects.toThrow(/statement timeout/)
    expect(items).toEqual([])

    state.refuse = () => false
    vi.setSystemTime(new Date('2026-04-20T15:35:05Z'))
    expect(await deliver(mail())).toMatchObject({ filings: [{ processed: 1, reason: 'email_body' }] })
    expect(documents).toHaveLength(1)
    expect(inbox(items)).toEqual([[null, 'received', documents[0].id]])
  })

  it.each([
    ['a file', zip, 'part-1'],
    ['a file in a forwarded mail', forwardedZip, 'part-1#0'],
  ])('beside %s the Inkorg refuses: the text is asked for again, and filed', async (_case, refused, key) => {
    const { documents, items, state, deliver } = world()

    // The refused file has its row; the receipt in the mail's text has none.
    state.refuse = (row) => row.resend_attachment_id === null
    await expect(deliver(mail([refused('part-1')]))).rejects.toThrow(/statement timeout/)
    expect(inbox(items)).toEqual([[key, 'error', null]])

    state.refuse = () => false
    expect(await deliver(mail([refused('part-1')]))).toMatchObject({ filings: [{ reason: 'email_body' }] })
    expect(documents).toHaveLength(1)
    expect(inbox(items)).toEqual([
      [key, 'error', null],
      [null, 'received', documents[0].id],
    ])
  })

  it('beside a file the Inkorg refuses, with the archive down: the text is asked for again, and filed', async () => {
    const { documents, items, state, deliver } = world()

    state.archiveDown = true
    await expect(deliver(mail([zip('part-1')]))).rejects.toThrow(/Bad Gateway/)
    await expect(deliver(mail([zip('part-1')]))).rejects.toThrow(/Bad Gateway/)
    expect(inbox(items)).toEqual([['part-1', 'error', null]])

    state.archiveDown = false
    await deliver(mail([zip('part-1')]))
    expect(inbox(items)).toEqual([
      ['part-1', 'error', null],
      [null, 'received', documents[0].id],
    ])
  })

  it.each([
    ['its text', [], null],
    ['its file', [pdf('part-1')], 'part-1'],
    ['a file in a forwarded mail', [forwardedPdf('part-1')], 'part-1#0'],
  ])('with the archive down for %s: no error row takes the receipt for handled while the mail can come again', async (_case, attachments, key) => {
    const { documents, items, state, deliver } = world()

    state.archiveDown = true
    await expect(deliver(mail(attachments), () => true)).rejects.toThrow(/Bad Gateway/)
    await expect(deliver(mail(attachments), () => true)).rejects.toThrow(/Bad Gateway/)
    expect(items).toEqual([])

    state.archiveDown = false
    await deliver(mail(attachments), () => true)
    expect(documents).toHaveLength(1)
    expect(inbox(items)).toEqual([[key, 'received', documents[0].id]])
  })

  it('takes up what is left: a refused file without its row, and the text', async () => {
    const { documents, items, state, deliver } = world()
    const received = () => mail([zip('part-1'), zip('part-2')])

    state.refuse = (row) => row.resend_attachment_id !== 'part-1'
    await expect(deliver(received())).rejects.toThrow(/statement timeout/)
    expect(inbox(items)).toEqual([['part-1', 'error', null]])

    state.refuse = () => false
    await deliver(received())
    expect(inbox(items)).toEqual([
      ['part-1', 'error', null],
      ['part-2', 'error', null],
      [null, 'received', documents[0].id],
    ])
  })

  it.each([
    ['alone', [], []],
    ['beside a file the Inkorg refuses', [zip('part-1')], [['part-1', 'error', null]]],
  ])('while the first delivery still reads the text, %s: both end on one row', async (_case, attachments, refusedRows) => {
    const { documents, items, deliver } = world()
    let read = () => {}
    vi.mocked(hasCapability).mockImplementationOnce(() => new Promise((resolve) => { read = () => resolve(false) }))

    const first = deliver(mail(attachments))
    await vi.waitFor(() => expect(hasCapability).toHaveBeenCalledOnce())
    await deliver(mail(attachments))
    read()
    await first

    expect(documents).toHaveLength(1)
    expect(inbox(items)).toEqual([...refusedRows, [null, 'received', documents[0].id]])
  })

  it.each([
    ['a file', pdf, 'part-1'],
    ['a file in a forwarded mail', forwardedPdf, 'part-1#0'],
  ])('whose receipt was %s does not file its text beside it', async (_case, receipt, key) => {
    const { documents, items, deliver } = world()
    await deliver(mail([receipt('part-1')]))
    const filed = inbox(items)
    expect(filed).toEqual([[key, 'received', documents[0].id]])

    await deliver(mail([receipt('part-1')]))
    expect(inbox(items)).toEqual(filed)
    expect(documents).toHaveLength(1)
  })

  it('changes nothing when it was all filed the first time', async () => {
    const { documents, items, deliver } = world()
    await deliver(mail([zip('part-1')]))
    const filed = inbox(items)
    expect(filed).toEqual([
      ['part-1', 'error', null],
      [null, 'received', documents[0].id],
    ])

    vi.setSystemTime(new Date('2026-04-20T10:05:05Z'))
    expect(await deliver(mail([zip('part-1')]))).toMatchObject({ filings: [{ processed: 1, reason: 'email_body_duplicate', inbox_item_id: items[1].id }] })
    expect(inbox(items)).toEqual(filed)
    expect(documents).toHaveLength(1)
  })
})
