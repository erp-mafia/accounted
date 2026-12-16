/**
 * Characterisation of the intake address (POST /inbound): what one received
 * mail becomes, written against the webhook while it still filed every mail
 * inline, and kept byte-identical when "one received mail for one company
 * becomes documents" moved into one provider-neutral function. The snapshot
 * beside this file is the parity proof.
 *
 * For each mail it records, in order: every database query (table, chain and
 * arguments), every Resend read, every body rendering, every hand-off to the
 * upload pipeline and the SIE import, every history append, the quota checks,
 * the storage write and download of the arrival's original, and the answer
 * Resend gets. Ids the code mints itself (an arrival's) are numbered by first
 * appearance; the bytes of a rendered PDF are not compared, only that a PDF
 * was handed on.
 */
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ trace: [] as string[], db: null as unknown }))

vi.mock('@/extensions/general/invoice-inbox/lib/resend-inbound', async () => {
  const actual = await vi.importActual<typeof import('@/extensions/general/invoice-inbox/lib/resend-inbound')>(
    '@/extensions/general/invoice-inbox/lib/resend-inbound',
  )
  return { ...actual, verifyInboundWebhook: vi.fn(), fetchReceivingEmail: vi.fn(), fetchInboundAttachment: vi.fn() }
})
vi.mock('@supabase/supabase-js', () => ({ createClient: vi.fn() }))
vi.mock('@/extensions/general/invoice-inbox/lib/upload-and-extract', async () => {
  const actual = await vi.importActual<typeof import('@/extensions/general/invoice-inbox/lib/upload-and-extract')>(
    '@/extensions/general/invoice-inbox/lib/upload-and-extract',
  )
  return { ...actual, uploadAndExtract: vi.fn() }
})
// The real renderer runs; the wrapper only records what it was asked.
vi.mock('@/extensions/general/invoice-inbox/lib/email-body-underlag', async () => {
  const actual = await vi.importActual<typeof import('@/extensions/general/invoice-inbox/lib/email-body-underlag')>(
    '@/extensions/general/invoice-inbox/lib/email-body-underlag',
  )
  return {
    ...actual,
    renderEmailBodyUnderlag: vi.fn(async (...args: Parameters<typeof actual.renderEmailBodyUnderlag>) => {
      h.trace.push(`render ${args.map((a) => JSON.stringify(a)).join(', ')}`)
      return actual.renderEmailBodyUnderlag(...args)
    }),
  }
})
vi.mock('@/lib/rate-limits/inbox', () => ({ checkInboxUploadRateLimit: vi.fn() }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn() }))
vi.mock('@/lib/import/sie-mail-proposal', () => ({ proposeMailedSIEFile: vi.fn() }))

import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import {
  fetchInboundAttachment,
  fetchReceivingEmail,
  verifyInboundWebhook,
  type ResendAttachmentDownload,
} from '@/extensions/general/invoice-inbox/lib/resend-inbound'
import { uploadAndExtract } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'
import { checkInboxUploadRateLimit, type InboxLimitResult } from '@/lib/rate-limits/inbox'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { proposeMailedSIEFile } from '@/lib/import/sie-mail-proposal'
import { createClient } from '@supabase/supabase-js'
import { createMockRequest, createTableMockSupabase, testRoutes, type TableMockResolver } from '@/tests/helpers'

const route = testRoutes(invoiceInboxExtension).find((r) => r.method === 'POST' && r.path === '/inbound')!

const DOMAIN = 'inbox.example'
const COMPANY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const COMPANY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const RECEIVED_AT = '2026-04-20T10:00:00Z'
const RAW_URL = 'https://inbound.resend.example/raw/em_1'
const RAW_EML = 'From: billing@supplier.example\r\nSubject: Faktura 1001\r\n\r\nSe bifogad faktura.'
const RECEIPT_HTML =
  '<div>Kvitto order 4711<br>Premium, 12 manader 1 188,00 kr<br>Moms 25% 237,60 kr<br>Totalt 1 188,00 kr<br>' +
  'Betalt med kort som slutar pa 1234 den 20 april 2026<br>Leverantoren AB, Gatan 1, 111 11 Stockholm, org.nr 556000-0000</div>'
const RECEIPT_TEXT =
  'Kvitto order 4711\nPremium, 12 manader 1 188,00 kr\nMoms 25% 237,60 kr\nTotalt 1 188,00 kr\n' +
  'Betalt med kort som slutar pa 1234 den 20 april 2026\nLeverantoren AB, Gatan 1, 111 11 Stockholm, org.nr 556000-0000'
const PDF_BYTES = new TextEncoder().encode('%PDF-1.4 faktura')
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

const itemId = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const docId = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const errorRowId = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const EXISTING_ARRIVAL = '40000000-0000-4000-8000-000000000001'

interface Inbox {
  id: string
  company_id: string
  status: string
}

interface AttachmentMeta {
  id: string
  filename: string | null
  size: number
  content_type: string
  content_id: string | null
  content_disposition: string | null
}

type UploadResult = {
  inbox_item_id?: string
  document_id?: string | null
  skip_reason?: string | null
  replaced_item_id?: string
  already_on_verifikat?: boolean
}

/** What the world holds before the mail arrives, and how each door answers. */
interface World {
  inboxes: Record<string, Inbox>
  owners?: Record<string, string | null>
  limits?: Record<string, InboxLimitResult>
  /** Rows already at (company, email, attachment): `${company}|${attachmentId}`. */
  existingItems?: Record<string, { id: string; status: string; raw_email_payload?: unknown }>
  /** Body underlag already filed for the mail, per company. */
  existingBodies?: Record<string, string>
  /** Companies whose arrival for this mail is already recorded. */
  existingArrivals?: string[]
  /** What each upload answers, in order; a fresh item and document otherwise. */
  uploads?: Array<UploadResult | Error>
  /** Downloads by attachment id; an Error makes the download fail. */
  downloads?: Record<string, ResendAttachmentDownload | Error>
  /** The HTML in cid form, when the mail embeds images by cid. */
  cidHtml?: string | null
  sie?: Awaited<ReturnType<typeof proposeMailedSIEFile>>
}

interface Mail {
  to?: string[] | null
  cc?: string[]
  bcc?: string[]
  received_for?: string[]
  from?: string
  subject?: string
  html?: string | null
  text?: string | null
  attachments?: AttachmentMeta[]
  raw?: boolean
}

// ── The trace ────────────────────────────────────────────────

function bytesOf(value: unknown): Uint8Array | null {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (value && typeof value === 'object' && (value as { type?: unknown }).type === 'Buffer' && Array.isArray((value as { data?: unknown }).data)) {
    return new Uint8Array((value as { data: number[] }).data)
  }
  return null
}

function describeBytes(bytes: Uint8Array): string {
  if (new TextDecoder('latin1').decode(bytes.slice(0, 5)) === '%PDF-' && bytes.byteLength > 64) return '<rendered pdf>'
  const sha = createHash('sha256').update(bytes).digest('hex').slice(0, 12)
  return `<${bytes.byteLength} bytes ${sha}>`
}

function j(value: unknown): string {
  // `this[key]` is the value before its own toJSON ran (a Date, a Buffer).
  return JSON.stringify(value, function (this: Record<string, unknown>, key: string, v: unknown) {
    const raw = this[key]
    if (raw === h.db) return '<db>'
    if (typeof raw === 'function') return '<fn>'
    if (raw instanceof Date) return '<now>'
    const bytes = bytesOf(raw)
    if (bytes) return describeBytes(bytes)
    if (raw instanceof Set) return [...raw]
    return v
  }) ?? 'undefined'
}

const trace = (line: string) => h.trace.push(line)

// ── The database ─────────────────────────────────────────────

interface Query {
  table: string
  ops: Array<{ m: string; args: unknown[] }>
}

const has = (q: Query, m: string) => q.ops.some((o) => o.m === m)
const eqOf = (q: Query, column: string) => q.ops.find((o) => o.m === 'eq' && o.args[0] === column)?.args[1]
const inOf = (q: Query, column: string) => q.ops.find((o) => o.m === 'in' && o.args[0] === column)?.args[1] as string[] | undefined

/** The tables a delivery may touch; any other fails the test. */
const TABLES = ['company_inboxes', 'companies', 'invoice_inbox_items', 'arrivals', 'arrival_outputs'] as const

function createDb(world: World) {
  let errorRows = 0
  const documentOf = new Map<string, string | null>()

  const answer = (q: Query): { data: unknown; error: unknown } => {
    const ok = (data: unknown) => ({ data, error: null })
    switch (q.table) {
      case 'company_inboxes':
        return ok(world.inboxes[String(eqOf(q, 'local_part'))] ?? null)
      case 'companies': {
        const owners = world.owners ?? {}
        const id = String(eqOf(q, 'id'))
        return ok({ created_by: id in owners ? owners[id] : `owner-of-${id.slice(0, 8)}` })
      }
      case 'invoice_inbox_items': {
        const company = String(eqOf(q, 'company_id'))
        if (has(q, 'insert')) {
          const id = errorRowId(++errorRows)
          documentOf.set(id, null)
          return ok(has(q, 'select') ? { id } : null)
        }
        if (has(q, 'delete')) return ok(null)
        const ids = inOf(q, 'id')
        if (ids) {
          return ok(ids.filter((id) => documentOf.has(id)).map((id) => ({ id, document_id: documentOf.get(id) ?? null })))
        }
        const parts = inOf(q, 'resend_attachment_id')
        if (parts) {
          return ok(
            parts
              .filter((part) => world.existingItems?.[`${company}|${part}`])
              .map((part) => ({ id: world.existingItems![`${company}|${part}`].id, resend_attachment_id: part })),
          )
        }
        if (has(q, 'is')) {
          const body = world.existingBodies?.[company]
          return ok(body ? [{ id: body }] : [])
        }
        const attachment = eqOf(q, 'resend_attachment_id')
        if (attachment !== undefined) return ok(world.existingItems?.[`${company}|${String(attachment)}`] ?? null)
        return ok(null)
      }
      case 'arrivals': {
        const upsert = q.ops.find((o) => o.m === 'upsert')
        if (upsert) return ok([{ ...(upsert.args[0] as Record<string, unknown>), created_at: '2026-04-20T10:00:05Z' }])
        const company = String(eqOf(q, 'company_id'))
        return ok(world.existingArrivals?.includes(company) ? { id: EXISTING_ARRIVAL, company_id: company } : null)
      }
      default:
        return ok(null)
    }
  }

  // Each query is traced when it is awaited, with its whole chain.
  const traced =
    (table: string): TableMockResolver =>
    (calls) => {
      const q: Query = { table, ops: calls.map((c) => ({ m: c.method, args: c.args })) }
      trace(`db ${q.table}.${q.ops.map((o) => `${o.m}(${o.args.map(j).join(', ')})`).join('.')}`)
      return answer(q)
    }
  const mock = createTableMockSupabase(Object.fromEntries(TABLES.map((table) => [table, traced(table)])))
  Object.assign(mock.supabase, {
    storage: {
      from: (bucket: string) => ({
        upload: async (path: string, bytes: unknown, opts: unknown) => {
          trace(`storage ${bucket}.upload(${j(path)}, ${j(bytes)}, ${j(opts)})`)
          return { data: { path }, error: null }
        },
      }),
    },
  })
  return { db: mock.supabase, tables: mock.tables, documentOf }
}

// ── One delivery ─────────────────────────────────────────────

const realFetch = globalThis.fetch

async function deliver(world: World, mail: Mail): Promise<string[]> {
  h.trace.length = 0
  const { db, tables, documentOf } = createDb(world)
  h.db = db
  vi.mocked(createClient).mockReturnValue(db as never)

  const createdAt = RECEIVED_AT
  const attachments = mail.attachments ?? []
  const data = {
    email_id: 'em_1',
    created_at: createdAt,
    from: mail.from ?? 'billing@supplier.example',
    to: mail.to === undefined ? [`acme-x7f2@${DOMAIN}`] : mail.to,
    cc: mail.cc ?? [],
    bcc: mail.bcc ?? [],
    received_for: mail.received_for ?? [],
    subject: mail.subject ?? 'Faktura 1001',
    message_id: '<m1@supplier.example>',
    attachments,
  }
  vi.mocked(verifyInboundWebhook).mockReturnValue({ type: 'email.received', created_at: createdAt, data } as never)

  const fullEmail = {
    object: 'email',
    id: 'em_1',
    to: data.to ?? [],
    from: data.from,
    created_at: createdAt,
    subject: data.subject,
    bcc: null,
    cc: data.cc,
    reply_to: ['ar@supplier.example'],
    received_for: data.received_for,
    html: mail.html === undefined ? null : mail.html,
    text: mail.text === undefined ? 'Se bifogad faktura.' : mail.text,
    headers: { 'Message-ID': '<m1@supplier.example>', 'DKIM-Signature': 'v=1; b=xyz', Date: 'Mon, 20 Apr 2026 10:00:00 +0000' },
    message_id: '<m1@supplier.example>',
    raw: mail.raw ? { download_url: RAW_URL, expires_at: '2026-04-20T11:00:00Z' } : null,
    attachments,
  }
  vi.mocked(fetchReceivingEmail).mockImplementation(async (emailId, opts) => {
    trace(`resend.get ${j(emailId)} ${j(opts ?? null)}`)
    if (opts?.htmlFormat === 'cid') return { ...fullEmail, html: world.cidHtml ?? null } as never
    return fullEmail as never
  })
  vi.mocked(fetchInboundAttachment).mockImplementation(async (emailId, attachmentId) => {
    trace(`resend.attachment ${j(emailId)} ${j(attachmentId)}`)
    const download = world.downloads?.[attachmentId]
    if (!download) throw new Error(`no download for ${attachmentId}`)
    if (download instanceof Error) throw download
    return download
  })

  const uploads = [...(world.uploads ?? [])]
  let uploaded = 0
  vi.mocked(uploadAndExtract).mockImplementation(async (_db, userId, companyId, file, source, emailMeta, ...rest) => {
    trace(`upload ${j(userId)} ${j(companyId)} ${j(file)} ${j(source)} ${j(emailMeta)}${rest.length ? ` ${j(rest)}` : ''}`)
    const next = uploads.shift()
    if (next instanceof Error) throw next
    uploaded += 1
    const result = { inbox_item_id: itemId(uploaded), document_id: docId(uploaded), ...next }
    documentOf.set(result.inbox_item_id, result.document_id ?? null)
    return result as never
  })
  vi.mocked(checkInboxUploadRateLimit).mockImplementation(async (_db, companyId) => {
    trace(`quota ${j(companyId)}`)
    return world.limits?.[companyId] ?? { ok: true }
  })
  vi.mocked(appendProcessingHistory).mockImplementation(async (input) => {
    trace(`history ${j(input)}`)
    return 'event-id'
  })
  vi.mocked(proposeMailedSIEFile).mockImplementation(async (_db, companyId, userId, file) => {
    trace(`sie ${j(companyId)} ${j(userId)} ${j(file)}`)
    return world.sie ?? { outcome: 'not_sie' }
  })
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== RAW_URL) return realFetch(input, init)
    trace(`fetch ${String(input)}`)
    return new Response(RAW_EML, { status: 200 })
  })

  const res = await route.handler(createMockRequest('/inbound', { method: 'POST', body: {} }))
  expect(tables().filter((table) => !(TABLES as readonly string[]).includes(table))).toEqual([])
  const retryAfter = res.headers.get('Retry-After')
  trace(`response ${res.status}${retryAfter ? ` retry-after=${retryAfter}` : ''} ${j(await res.json())}`)

  // Number the ids the code mints itself, by first appearance.
  const known = new Map<string, string>()
  return h.trace.map((line) =>
    line.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, (id) => {
      if (/^[1-5]000000[0-9]-|^aaaaaaaa-|^bbbbbbbb-/.test(id)) return id
      if (!known.has(id)) known.set(id, `<minted-${known.size + 1}>`)
      return known.get(id)!
    }),
  )
}

// ── Mails ────────────────────────────────────────────────────

const inboxA: Inbox = { id: 'inbox-a', company_id: COMPANY_A, status: 'active' }
const inboxB: Inbox = { id: 'inbox-b', company_id: COMPANY_B, status: 'active' }
const oneInbox = { 'acme-x7f2': inboxA }

const pdf = (id: string, filename = 'faktura.pdf'): AttachmentMeta => ({
  id,
  filename,
  size: 4_000,
  content_type: 'application/pdf',
  content_id: null,
  content_disposition: 'attachment',
})
const pdfDownload = (id: string, filename = 'faktura.pdf'): ResendAttachmentDownload => ({
  id,
  filename,
  contentType: 'application/pdf',
  buffer: PDF_BYTES.slice().buffer as ArrayBuffer,
})
const logo = (id: string, disposition: string | null, contentId: string | null): AttachmentMeta => ({
  id,
  filename: `${id}.png`,
  size: 2_000,
  content_type: 'image/png',
  content_id: contentId,
  content_disposition: disposition,
})

function forwardedEml(): string {
  return [
    'From: Leverantoren <no-reply@leverantor.example>',
    'To: anna@company.example',
    'Subject: Er faktura 2002',
    'Date: Mon, 20 Apr 2026 11:30:00 +0200',
    'Message-ID: <inner-1@leverantor.example>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="OUTER"',
    '',
    '--OUTER',
    'Content-Type: multipart/related; boundary="REL"',
    '',
    '--REL',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Se bifogad faktura</p><img src="cid:logo@leverantor">',
    '--REL',
    'Content-Type: image/png; name="logo.png"',
    'Content-Transfer-Encoding: base64',
    'Content-ID: <logo@leverantor>',
    'Content-Disposition: inline; filename="logo.png"',
    '',
    Buffer.from(PNG_BYTES).toString('base64'),
    '--REL--',
    '--OUTER',
    'Content-Type: application/pdf; name="faktura-2002.pdf"',
    'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="faktura-2002.pdf"',
    '',
    Buffer.from(PDF_BYTES).toString('base64'),
    '--OUTER--',
    '',
  ].join('\r\n')
}

const EML_META: AttachmentMeta = {
  id: 'att_eml',
  filename: 'Er faktura 2002.eml',
  size: 3_000,
  content_type: 'message/rfc822',
  content_id: null,
  content_disposition: 'attachment',
}
const emlDownload = (): ResendAttachmentDownload => ({
  id: 'att_eml',
  filename: 'Er faktura 2002.eml',
  contentType: 'message/rfc822',
  buffer: new Uint8Array(Buffer.from(forwardedEml(), 'utf8')).buffer as ArrayBuffer,
})

describe('POST /inbound, characterised', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.RESEND_INBOUND_DOMAIN = DOMAIN
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost'
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    process.env = { ...originalEnv }
  })

  /** Only the clock: the mail is young enough for Resend to deliver it again. */
  const oneMinuteAfterReceipt = () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-04-20T10:01:00Z'))
  }

  it('an attachment mail', async () => {
    expect(
      await deliver(
        { inboxes: oneInbox, downloads: { att_1: pdfDownload('att_1') } },
        { to: [`acme-x7f2+lev@${DOMAIN}`], attachments: [pdf('att_1')], raw: true },
      ),
    ).toMatchSnapshot()
  })

  it('a body-only receipt mail', async () => {
    expect(
      await deliver({ inboxes: oneInbox }, { subject: 'Ditt kvitto', html: RECEIPT_HTML, text: RECEIPT_TEXT }),
    ).toMatchSnapshot()
  })

  it('a mail with nothing in it', async () => {
    expect(await deliver({ inboxes: oneInbox }, { html: null, text: '' })).toMatchSnapshot()
  })

  it('an inline logo, the plain-text part and a calendar invite next to a PDF', async () => {
    expect(
      await deliver(
        { inboxes: oneInbox, downloads: { att_pdf: pdfDownload('att_pdf') } },
        {
          attachments: [
            logo('att_logo', 'inline', '<logo1>'),
            { id: 'att_txt', filename: 'ATT00001.txt', size: 40, content_type: 'text/plain', content_id: null, content_disposition: 'attachment' },
            { id: 'att_ics', filename: 'invite.ics', size: 900, content_type: 'text/calendar; method=REQUEST', content_id: null, content_disposition: 'attachment' },
            pdf('att_pdf'),
          ],
        },
      ),
    ).toMatchSnapshot()
  })

  it('logos marked attachment but embedded by cid, on a receipt body', async () => {
    expect(
      await deliver(
        { inboxes: oneInbox, cidHtml: `${RECEIPT_HTML}<img src="cid:logo1"><img src="cid:logo2">` },
        {
          subject: 'Bokningsbekraftelse',
          html: RECEIPT_HTML,
          text: RECEIPT_TEXT,
          attachments: [logo('att_l1', 'attachment', 'logo1'), logo('att_l2', 'attachment', 'logo2')],
        },
      ),
    ).toMatchSnapshot()
  })

  it('a forwarded mail (message/rfc822) with a PDF and a logo inside', async () => {
    expect(
      await deliver(
        { inboxes: oneInbox, downloads: { att_eml: emlDownload() } },
        { subject: 'Fwd: Er faktura 2002', attachments: [EML_META] },
      ),
    ).toMatchSnapshot()
  })

  it('a Resend retry of a forwarded mail whose PDF was filed', async () => {
    expect(
      await deliver(
        {
          inboxes: oneInbox,
          downloads: { att_eml: emlDownload() },
          existingItems: { [`${COMPANY_A}|att_eml#1`]: { id: itemId(90), status: 'pending' } },
          existingArrivals: [COMPANY_A],
        },
        { subject: 'Fwd: Er faktura 2002', attachments: [EML_META] },
      ),
    ).toMatchSnapshot()
  })

  it('a Resend retry of a mail whose attachment was filed', async () => {
    expect(
      await deliver(
        {
          inboxes: oneInbox,
          existingItems: { [`${COMPANY_A}|att_1`]: { id: itemId(90), status: 'pending' } },
          existingArrivals: [COMPANY_A],
        },
        { attachments: [pdf('att_1')], raw: true },
      ),
    ).toMatchSnapshot()
  })

  it('a Resend retry of a body-only receipt mail', async () => {
    expect(
      await deliver(
        { inboxes: oneInbox, existingBodies: { [COMPANY_A]: itemId(91) }, existingArrivals: [COMPANY_A] },
        { subject: 'Ditt kvitto', html: RECEIPT_HTML, text: RECEIPT_TEXT },
      ),
    ).toMatchSnapshot()
  })

  it('a Resend retry that replaces a transient error row', async () => {
    expect(
      await deliver(
        {
          inboxes: oneInbox,
          downloads: { att_1: pdfDownload('att_1') },
          existingItems: { [`${COMPANY_A}|att_1`]: { id: itemId(92), status: 'error', raw_email_payload: { transient: true } } },
        },
        { attachments: [pdf('att_1')] },
      ),
    ).toMatchSnapshot()
  })

  it('a mail to two companies, one raw download for both', async () => {
    expect(
      await deliver(
        { inboxes: { 'acme-x7f2': inboxA, 'beta-q9z1': inboxB }, downloads: { att_1: pdfDownload('att_1') } },
        { to: [`acme-x7f2+lev@${DOMAIN}`, `beta-q9z1@${DOMAIN}`], attachments: [pdf('att_1')], raw: true },
      ),
    ).toMatchSnapshot()
  })

  it('a Bcc delivery named only in its own field', async () => {
    expect(
      await deliver(
        { inboxes: oneInbox, downloads: { att_1: pdfDownload('att_1') } },
        { to: ['ekonomi@company.example'], bcc: [`acme-x7f2+ver@${DOMAIN}`], attachments: [pdf('att_1')] },
      ),
    ).toMatchSnapshot()
  })

  it('a group or mail-rule delivery named only by received_for', async () => {
    expect(
      await deliver(
        { inboxes: oneInbox, downloads: { att_1: pdfDownload('att_1') } },
        {
          to: null,
          received_for: ['bokforing@company.example', `<acme-x7f2@${DOMAIN}>`],
          attachments: [pdf('att_1')],
        },
      ),
    ).toMatchSnapshot()
  })

  it('a young mail over the minute cap goes back to Resend', async () => {
    oneMinuteAfterReceipt()
    expect(
      await deliver(
        {
          inboxes: { 'acme-x7f2': inboxA, 'beta-q9z1': inboxB },
          limits: { [COMPANY_B]: { ok: false, scope: 'minute', retryAfterSec: 42 } },
        },
        {
          to: [`acme-x7f2@${DOMAIN}`, `beta-q9z1@${DOMAIN}`],
          attachments: [pdf('att_1')],
        },
      ),
    ).toMatchSnapshot()
  })

  it('an old mail over the minute cap, and a mail over the day cap, are dropped and recorded', async () => {
    const minute = await deliver(
      { inboxes: oneInbox, limits: { [COMPANY_A]: { ok: false, scope: 'minute', retryAfterSec: 30 } } },
      { attachments: [pdf('att_1')], raw: true },
    )
    // The day cap is the flood backstop: a young mail over it is dropped too.
    oneMinuteAfterReceipt()
    const day = await deliver(
      {
        inboxes: { 'acme-x7f2': inboxA, 'beta-q9z1': inboxB },
        limits: { [COMPANY_A]: { ok: false, scope: 'day', retryAfterSec: 3600 } },
        downloads: { att_1: pdfDownload('att_1') },
      },
      {
        to: [`acme-x7f2@${DOMAIN}`, `beta-q9z1@${DOMAIN}`],
        attachments: [pdf('att_1')],
      },
    )
    expect({ minute, day }).toMatchSnapshot()
  })

  it('an SIE file mailed in, and one the import refuses', async () => {
    const sieMeta: AttachmentMeta = {
      id: 'att_sie',
      filename: 'kassa-20260420.se',
      size: 800,
      content_type: 'application/octet-stream',
      content_id: null,
      content_disposition: 'attachment',
    }
    const sieDownload: ResendAttachmentDownload = {
      id: 'att_sie',
      filename: 'kassa-20260420.se',
      contentType: 'application/octet-stream',
      buffer: new TextEncoder().encode('#FLAGGA 0\r\n#SIETYP 4\r\n').buffer as ArrayBuffer,
    }
    const proposed = await deliver(
      { inboxes: oneInbox, downloads: { att_sie: sieDownload }, sie: { outcome: 'proposed', operationId: 'op-1' } },
      { attachments: [sieMeta, { id: 'att_txt', filename: null, size: 40, content_type: 'text/plain', content_id: null, content_disposition: null }] },
    )
    const refused = await deliver(
      { inboxes: oneInbox, downloads: { att_sie: sieDownload }, sie: { outcome: 'refused', message: 'Filen saknar verifikat.' } },
      { attachments: [sieMeta] },
    )
    expect({ proposed, refused }).toMatchSnapshot()
  })

  it('a file the company already had on a verifikat, and one it already had in the inbox', async () => {
    expect(
      await deliver(
        {
          inboxes: oneInbox,
          downloads: { att_1: pdfDownload('att_1'), att_2: pdfDownload('att_2', 'kvitto.pdf') },
          uploads: [{ already_on_verifikat: true }, { skip_reason: 'duplicate_content', inbox_item_id: itemId(93) }],
        },
        { attachments: [pdf('att_1'), pdf('att_2', 'kvitto.pdf')], raw: true },
      ),
    ).toMatchSnapshot()
  })

  it('an overlapping delivery that filed the attachment first, and one whose error row this filing replaced', async () => {
    expect(
      await deliver(
        {
          inboxes: oneInbox,
          downloads: { att_1: pdfDownload('att_1'), att_2: pdfDownload('att_2', 'kvitto.pdf') },
          uploads: [{ skip_reason: 'duplicate_delivery', inbox_item_id: itemId(94) }, { replaced_item_id: itemId(95) }],
        },
        { attachments: [pdf('att_1'), pdf('att_2', 'kvitto.pdf')] },
      ),
    ).toMatchSnapshot()
  })

  it('a refused type next to a short note, and a calendar invite alone next to a receipt body', async () => {
    const zip = await deliver(
      {
        inboxes: oneInbox,
        downloads: { att_zip: { id: 'att_zip', filename: 'fakturor.zip', contentType: 'application/zip', buffer: new Uint8Array([0x50, 0x4b, 3, 4]).buffer as ArrayBuffer } },
      },
      {
        to: [`acme-x7f2+lev@${DOMAIN}`],
        text: 'Se bifogat.',
        attachments: [{ id: 'att_zip', filename: 'fakturor.zip', size: 4, content_type: 'application/zip', content_id: null, content_disposition: 'attachment' }],
      },
    )
    const ics = await deliver(
      {
        inboxes: oneInbox,
        downloads: { att_ics: { id: 'att_ics', filename: 'bokning.ics', contentType: 'text/calendar', buffer: new TextEncoder().encode('BEGIN:VCALENDAR').buffer as ArrayBuffer } },
      },
      {
        subject: 'Bokningsbekraftelse',
        html: RECEIPT_HTML,
        text: RECEIPT_TEXT,
        attachments: [{ id: 'att_ics', filename: 'bokning.ics', size: 15, content_type: 'text/calendar', content_id: null, content_disposition: 'attachment' }],
      },
    )
    expect({ zip, ics }).toMatchSnapshot()
  })

  it('an HTML invoice attachment, and an attachment that cannot be fetched or filed', async () => {
    expect(
      await deliver(
        {
          inboxes: oneInbox,
          downloads: {
            att_html: { id: 'att_html', filename: 'faktura.html', contentType: 'text/html', buffer: new TextEncoder().encode('<p>Faktura 3003, att betala 500 kr</p>').buffer as ArrayBuffer },
            att_gone: new Error('Download URL returned 404 for attachment att_gone'),
            att_3: pdfDownload('att_3', 'tredje.pdf'),
          },
          uploads: [{}, new Error('storage unavailable')],
        },
        {
          attachments: [
            { id: 'att_html', filename: 'faktura.html', size: 40, content_type: 'text/html', content_id: null, content_disposition: 'attachment' },
            pdf('att_gone', 'borta.pdf'),
            pdf('att_3', 'tredje.pdf'),
          ],
        },
      ),
    ).toMatchSnapshot()
  })

  it('a mail with more documents than one mail files', async () => {
    const attachments = Array.from({ length: 22 }, (_, i) => pdf(`att_${i + 1}`, `faktura-${i + 1}.pdf`))
    const downloads = Object.fromEntries(attachments.map((a) => [a.id, pdfDownload(a.id, a.filename!)]))
    expect(await deliver({ inboxes: oneInbox, downloads }, { attachments: [logo('att_logo', 'inline', 'logo'), ...attachments] })).toMatchSnapshot()
  })

  it('a mail to more inboxes than one mail is filed for', async () => {
    const names = ['acme-x7f2', 'beta-q9z1', 'gamma-1', 'delta-2', 'epsilon-3', 'zeta-4']
    const inboxes = Object.fromEntries(
      names.map((name, i) => [
        name,
        { id: `inbox-${i + 1}`, company_id: `5000000${i + 1}-0000-4000-8000-000000000000`, status: 'active' },
      ]),
    )
    expect(
      await deliver(
        { inboxes },
        { to: names.map((n) => `${n}@${DOMAIN}`), subject: 'Ditt kvitto', html: RECEIPT_HTML, text: RECEIPT_TEXT },
      ),
    ).toMatchSnapshot()
  })

  it('refusals before anything is filed: an unknown address, a retired one, a company with no owner', async () => {
    const unknown = await deliver({ inboxes: {} }, { attachments: [pdf('att_1')] })
    const retired = await deliver({ inboxes: { 'acme-x7f2': { ...inboxA, status: 'deprecated' } } }, { attachments: [pdf('att_1')] })
    const ownerless = await deliver({ inboxes: oneInbox, owners: { [COMPANY_A]: null } }, { attachments: [pdf('att_1')] })
    expect({ unknown, retired, ownerless }).toMatchSnapshot()
  })
})
