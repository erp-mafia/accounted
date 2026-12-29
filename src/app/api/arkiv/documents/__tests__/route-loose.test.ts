/**
 * GET /api/arkiv/documents?loose=true: the archived documents a person can
 * put on a verifikat as they are (lib/arkiv/documents/loose-documents.ts), what the
 * verifikat's underlag picker lists under "Arkiv". A document taken out of
 * the Inkorg was in neither of its two lists. Answered by the in-memory
 * PostgREST of tests/gateway-supabase.ts, so the filters are applied, not
 * only recorded.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseJsonResponse } from '@/tests/helpers'
import { createGatewaySupabase, GATEWAY_URL_LIMIT, type GatewayOptions } from '@/tests/gateway-supabase'

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn() }))
vi.mock('@/lib/auth/api-keys', async (original) => ({ ...(await original<object>()), createServiceClientNoCookies: vi.fn() }))

import { NextResponse } from 'next/server'
import { GET } from '../route'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { requireAuth } from '@/lib/auth/require-auth'
import { getActiveCompanyId } from '@/lib/company/context'

type Row = Record<string, unknown>
type ListBody = { data: Array<{ document_id: string; linked: { journal_entry_id: string | null } }> }

const COMPANY = '5b0c3c1e-0000-4000-8000-000000000001'
const OTHER_COMPANY = '5b0c3c1e-0000-4000-8000-000000000002'
const uuid = (n: number, prefix: string) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`
const doc = (n: number) => uuid(n, 'dddddddd')
const entry = (n: number) => uuid(n, 'eeeeeeee')

/** An archived document on no verifikat; `n` orders them, the highest newest. */
const attachment = (n: number, over: Row = {}): Row => ({
  id: doc(n), company_id: COMPANY, created_at: new Date(Date.UTC(2026, 9, 1, 8, 0) + n * 60_000).toISOString(), file_name: `kvitto-${n}.pdf`,
  mime_type: 'application/pdf', file_size_bytes: 1000, doc_type: 'receipt', admission_state: 'admitted', journal_entry_id: null,
  journal_entry_line_id: null, is_current_version: true, extracted_data: null, page_count: 1, ...over,
})
const item = (documentId: string, over: Row = {}): Row => ({
  id: `item-${documentId}`, company_id: COMPANY, document_id: documentId, status: 'ready', matched_transaction_id: null,
  created_supplier_invoice_id: null, created_journal_entry_id: null, routed_to_arkiv_at: null, ...over,
})

/** A page of a document, with its document's verifikat as the read embeds it. */
const page = (document: Row, text: string, pageNo = 1): Row => ({
  company_id: document.company_id, document_id: document.id, page_no: pageNo, tsv: text, created_at: document.created_at,
  document_attachments: { journal_entry_id: document.journal_entry_id },
})

/** The member's session, which sees no colleague's invoice deliveries (their SELECT policy), and the service role, which does. */
function useGateway({ invoice_deliveries = [], ...tables }: Record<string, Row[]>, options: GatewayOptions = {}) {
  const gateway = createGatewaySupabase(tables, options)
  ;(createServiceClientNoCookies as ReturnType<typeof vi.fn>).mockReturnValue(createGatewaySupabase({ invoice_deliveries }, options).supabase)
  ;(requireAuth as ReturnType<typeof vi.fn>).mockResolvedValue({ user: { id: 'user-1', email: 't@t.se' }, supabase: gateway.supabase })
  return gateway
}

const call = async (qs: string) => {
  const { status, body } = await parseJsonResponse<ListBody>(await GET(new Request(`http://localhost/api/arkiv/documents${qs}`), {} as never))
  return { status, ids: status === 200 ? body.data.map((r) => r.document_id) : null }
}

beforeEach(() => {
  vi.clearAllMocks()
  ;(getActiveCompanyId as ReturnType<typeof vi.fn>).mockResolvedValue(COMPANY)
})

describe('GET /api/arkiv/documents?loose=true', () => {
  it('refuses a caller who is not signed in', async () => {
    ;(requireAuth as ReturnType<typeof vi.fn>).mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await call('?loose=true')).status).toBe(401)
  })

  it('refuses another value than true, and a folder beside it', async () => {
    useGateway({})
    expect((await call('?loose=1')).status).toBe(400)
    expect((await call('?loose=true&folder=receipts')).status).toBe(400)
  })

  it('lists a document taken out of the Inkorg, and one still in it, newest first', async () => {
    const { unmodelled } = useGateway({
      document_attachments: [attachment(1), attachment(2), attachment(3, { journal_entry_id: entry(1) })],
      // Document 1 has no inbox item any more; document 2 waits in the Inkorg.
      invoice_inbox_items: [item(doc(2))],
    })
    expect(await call('?loose=true')).toEqual({ status: 200, ids: [doc(2), doc(1)] })
    expect(unmodelled).toEqual([])
  })

  it('leaves out what another record holds: linked here, its own verifikat would later lack it', async () => {
    const { unmodelled } = useGateway({
      document_attachments: Array.from({ length: 11 }, (_, i) => attachment(i + 1)),
      transactions: [{ company_id: COMPANY, document_id: doc(1) }],
      supplier_invoices: [{ company_id: COMPANY, document_id: doc(2) }],
      expense_claims: [{ company_id: COMPANY, document_id: doc(3) }],
      spend_items: [{ company_id: COMPANY, document_ids: [doc(99), doc(10)] }],
      inventory_counts: [{ company_id: COMPANY, signed_document_id: doc(11) }],
      employee_expense_reports: [
        { company_id: COMPANY, document_id: doc(4), status: 'pending' },
        // Decided: the report holds its receipt no more.
        { company_id: COMPANY, document_id: doc(8), status: 'rejected' },
      ],
      invoice_inbox_items: [
        item(doc(5), { matched_transaction_id: uuid(1, 'aaaaaaaa') }),
        item(doc(6), { created_supplier_invoice_id: uuid(1, 'bbbbbbbb') }),
        item(doc(7), { created_journal_entry_id: entry(1) }),
        item(doc(9), { routed_to_arkiv_at: '2026-10-02T08:00:00Z' }),
      ],
    })
    expect(await call('?loose=true')).toEqual({ status: 200, ids: [doc(9), doc(8)] })
    expect(unmodelled).toEqual([])
  })

  it('leaves out what a proposal waiting for approval names, in whichever field: approved, its verifikat needs it', async () => {
    const proposal = (n: number, status: string, params: Row, company_id = COMPANY): Row => ({ id: uuid(n, 'ffffffff'), company_id, status, params })
    const { unmodelled } = useGateway({
      document_attachments: Array.from({ length: 7 }, (_, i) => attachment(i + 1)),
      pending_operations: [
        proposal(1, 'pending', { kind: 'confirmed', evidence_document_id: doc(1) }),
        proposal(2, 'committing', { links: [{ document_id: doc(2), journal_entry_id: entry(1) }] }),
        proposal(3, 'pending', { attachment_document_ids: [doc(3).toUpperCase()] }),
        // Decided, another company's, and one that carries nothing: they hold no document here.
        proposal(4, 'rejected', { document_id: doc(4) }),
        proposal(5, 'committed', { document_id: doc(5) }),
        proposal(6, 'pending', { document_id: doc(6) }, OTHER_COMPANY),
        { id: uuid(7, 'ffffffff'), company_id: COMPANY, status: 'pending', params: null },
      ],
    })
    expect(await call('?loose=true')).toEqual({ status: 200, ids: [doc(7), doc(6), doc(5), doc(4)] })
    expect(unmodelled).toEqual([])
  })

  it('leaves out what Accounted archived itself: the PDF of a sent invoice waits for the payment verifikat', async () => {
    const { unmodelled } = useGateway({
      document_attachments: [
        attachment(1, { upload_source: 'system', file_name: 'faktura-1001.pdf' }),
        attachment(2, { upload_source: null }),
        attachment(3, { upload_source: 'email' }),
      ],
    })
    expect(await call('?loose=true')).toEqual({ status: 200, ids: [doc(3), doc(2)] })
    expect(await call('?loose=true&q=faktura')).toEqual({ status: 200, ids: [] })
    expect(unmodelled).toEqual([])
  })

  it('leaves out an invoice PDF a colleague imported from the previous system: only its delivery holds it', async () => {
    const { unmodelled } = useGateway({
      document_attachments: [attachment(1, { upload_source: 'api', file_name: 'Faktura 1001.pdf' }), attachment(2, { upload_source: 'api' })],
      invoice_deliveries: [
        { company_id: COMPANY, document_attachment_id: doc(1), channel: 'import', status: 'sent' },
        { company_id: OTHER_COMPANY, document_attachment_id: doc(2), channel: 'import', status: 'sent' },
      ],
    })
    expect(await call('?loose=true')).toEqual({ status: 200, ids: [doc(2)] })
    expect(await call('?loose=true&q=faktura')).toEqual({ status: 200, ids: [] })
    expect(unmodelled).toEqual([])
  })

  it('leaves out a superseded version, a line link, a discarded file, a bank payload and another company', async () => {
    useGateway({
      document_attachments: [
        attachment(1, { is_current_version: false }),
        attachment(2, { journal_entry_line_id: uuid(1, 'cccccccc') }),
        attachment(3, { admission_state: 'discarded' }),
        attachment(4, { mime_type: 'application/json' }),
        attachment(5, { company_id: OTHER_COMPANY }),
        attachment(6),
      ],
    })
    expect(await call('?loose=true')).toEqual({ status: 200, ids: [doc(6)] })
  })

  it('finds an old document by file name and by page text behind newer booked ones with the same words', async () => {
    const booked = Array.from({ length: 600 }, (_, i) => attachment(i + 10, { file_name: `faktura-${i}.pdf`, journal_entry_id: entry(i + 1) }))
    const scan = attachment(2, { file_name: 'scan.pdf' })
    const { requests, unmodelled } = useGateway({
      document_attachments: [...booked, attachment(1, { file_name: 'faktura-SB1.pdf' }), scan],
      document_pages: [...booked.map((d) => page(d, 'Faktura Leverantören AB')), page(scan, 'Faktura Leverantören AB'), page(scan, 'Faktura sida två', 2)],
    })
    expect(await call('?loose=true&q=faktura&limit=100')).toEqual({ status: 200, ids: [doc(2), doc(1)] })
    // No page carries every word, so any of them will do, as in the archive's own search.
    expect(await call('?loose=true&q=leverantören+kvartal')).toEqual({ status: 200, ids: [doc(2)] })
    expect(requests.every((r) => r.url.length <= GATEWAY_URL_LIMIT)).toBe(true)
    expect(unmodelled).toEqual([])
  })

  it('finds an old document by file name behind more newer matches than one read answers that can never be listed', async () => {
    const payloads = Array.from({ length: 600 }, (_, i) => attachment(i + 10, { file_name: `psd2-response-2026-12-${i}.json`, mime_type: 'application/json' }))
    const sent = Array.from({ length: 600 }, (_, i) => attachment(i + 700, { file_name: `2026-12-faktura-${i}.pdf`, upload_source: 'system' }))
    useGateway({ document_attachments: [...payloads, ...sent, attachment(1, { file_name: 'Hyra 2026-12.pdf' })] })
    expect(await call('?loose=true&q=2026-12')).toEqual({ status: 200, ids: [doc(1)] })
  })

  it('fills the page past newer documents that something holds', async () => {
    const held = Array.from({ length: 120 }, (_, i) => attachment(i + 10))
    useGateway({
      document_attachments: [...held, attachment(1), attachment(2)],
      transactions: held.map((d) => ({ company_id: COMPANY, document_id: d.id })),
    })
    expect(await call('?loose=true&limit=100')).toEqual({ status: 200, ids: [doc(2), doc(1)] })
  })

  it.each([
    'transactions',
    'supplier_invoices',
    'expense_claims',
    'spend_items',
    'inventory_counts',
    'employee_expense_reports',
    'invoice_inbox_items',
    'invoice_deliveries',
    'pending_operations',
  ])(
    'answers an error, never a held document as free, when %s cannot be read',
    async (table) => {
      useGateway({ document_attachments: [attachment(1)] }, { refuse: (request) => request.table === table })
      expect((await call('?loose=true')).status).toBe(500)
    },
  )

  it('answers an error, never an empty search, when the page text cannot be read', async () => {
    useGateway({ document_attachments: [attachment(1)] }, { refuse: (request) => request.table === 'document_pages' })
    expect((await call('?loose=true&q=kvitto')).status).toBe(500)
  })
})
