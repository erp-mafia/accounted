/**
 * An inbox item whose supplier invoice was credited is registered again: the
 * conversion takes it (no INBOX_ITEM_ALREADY_CONVERTED, no
 * INBOX_ITEM_ALREADY_BOOKED for the credited verifikat its document stays
 * on), the new registration gets a byte-identical copy of the document, and
 * the item names the new invoice. An item whose invoice still stands is
 * refused as before. The same conversion runs on real Postgres in
 * tests/pg/credited-underlag-registers-again.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import {
  createTableMockSupabase,
  makeCompanySettings,
  makeInvoiceInboxItem,
  makeSupplier,
  type TableMockResolver,
} from '@/tests/helpers'

vi.mock('@/lib/bookkeeping/supplier-invoice-entries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/supplier-invoice-entries')>()),
  createSupplierInvoiceRegistrationEntry: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/chart-vat-treatments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/chart-vat-treatments')>()),
  fetchChartVatTreatments: vi.fn(async () => new Map()),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('../inbox-pair-guard', () => ({ refuseWhenPairBooked: vi.fn(async () => null) }))
vi.mock('@/lib/supplier-invoices/credit-target', () => ({ resolveInboxCreditTarget: vi.fn(async () => null) }))
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/document-service')>()),
  linkToJournalEntry: vi.fn(async () => ({})),
}))
vi.mock('@/lib/documents/link-document', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents/link-document')>()),
  linkDocumentCopyToVoucher: vi.fn(async () => ({ ok: true, document: { id: 'copy-1' }, source_document_id: 'doc-1', reused: false })),
  archiveDocumentCopy: vi.fn(async () => ({ id: 'copy-floating' })),
}))

import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { createSupplierInvoiceRegistrationEntry } from '@/lib/bookkeeping/supplier-invoice-entries'
import { linkToJournalEntry } from '@/lib/core/documents/document-service'
import { archiveDocumentCopy, linkDocumentCopyToVoucher } from '@/lib/documents/link-document'
import { postingPort } from '@/lib/posting/port'
import { convertInboxItemToSupplierInvoice } from '../inbox-convert'

const RIGHT_SUPPLIER = '00000000-0000-4000-8000-000000000002'

const BODY = CreateSupplierInvoiceSchema.parse({
  supplier_id: RIGHT_SUPPLIER,
  supplier_invoice_number: 'F-2041',
  invoice_date: '2026-03-02',
  due_date: '2026-04-01',
  items: [{ description: 'Konsulttjänster', amount: 1000, account_number: '6200', vat_rate: 0.25 }],
})

const has = (chain: { method: string; args: unknown[] }[], method: string, ...args: unknown[]) =>
  chain.some((c) => c.method === method && args.every((arg, i) => c.args[i] === arg))

const hasIn = (chain: { method: string; args: unknown[] }[], column: string, value: string) =>
  chain.some((c) => c.method === 'in' && c.args[0] === column && (c.args[1] as unknown[]).includes(value))

/**
 * The credited invoice the item was registered as (si-credited, booked on
 * je-credited, where its document doc-1 stays), its kreditfaktura cn-1 with
 * the verifikat je-cn, and the invoice this conversion inserts (si-new).
 */
function supplierInvoices(creditedStatus: string): TableMockResolver {
  const original = {
    id: 'si-credited',
    status: creditedStatus,
    is_credit_note: false,
    credited_invoice_id: null,
    registration_journal_entry_id: 'je-credited',
    payment_journal_entry_id: null,
  }
  return (chain) => {
    if (has(chain, 'insert')) return { data: { id: 'si-new', status: 'registered', invoice_date: '2026-03-02', registration_journal_entry_id: null, document_id: 'doc-1' } }
    if (has(chain, 'update')) return { data: null }
    if (has(chain, 'eq', 'is_credit_note', true)) return { data: [{ credited_invoice_id: 'si-credited', registration_journal_entry_id: 'je-cn' }] }
    if (hasIn(chain, 'registration_journal_entry_id', 'je-credited')) return { data: [original] }
    if (has(chain, 'in')) return { data: [] }
    if (has(chain, 'eq', 'document.sha256_hash', 'pdf')) return { data: [original] }
    if (has(chain, 'eq', 'id', 'si-credited')) return { data: original }
    return { data: null }
  }
}

let db: ReturnType<typeof createTableMockSupabase>

const TIMED_OUT = { error: { code: '57014', message: 'canceling statement due to statement timeout' } }

function setUp(options: { creditedStatus?: string; creditVerifikat?: string; settings?: Record<string, unknown>; firstClaimFails?: boolean } = {}) {
  let claims = 0
  db = createTableMockSupabase({
    invoice_inbox_items: (chain) =>
      has(chain, 'update')
        ? (options.firstClaimFails && ++claims === 1 ? TIMED_OUT : { data: [{ id: 'item-1' }] })
        : {
            data: {
              ...makeInvoiceInboxItem({ id: 'item-1', document_id: 'doc-1', created_supplier_invoice_id: 'si-credited' }),
              document_hold: { journal_entry_id: 'je-credited', entry: { status: 'posted' } },
            },
          },
    suppliers: { data: makeSupplier({ id: RIGHT_SUPPLIER, name: 'Rätt Leverantör AB', supplier_type: 'swedish_business' }) },
    company_settings: { data: makeCompanySettings(options.settings ?? { accounting_method: 'accrual', vat_registered: true }) },
    'rpc:get_next_arrival_number': { data: 43 },
    supplier_invoices: supplierInvoices(options.creditedStatus ?? 'credited'),
    supplier_invoice_items: { data: [{ id: 'line-1', sort_order: 0 }] },
    // The kreditfaktura's verifikat, posted unless a test reverses it by hand.
    journal_entries: { data: [{ id: 'je-cn', status: options.creditVerifikat ?? 'posted' }] },
    document_attachments: (chain) =>
      has(chain, 'eq', 'entry.status', 'posted')
        ? { data: [{ journal_entry_id: 'je-credited' }] }
        : { data: { id: 'doc-1', sha256_hash: 'pdf' } },
  })
}

const convert = (options: { dryRun?: boolean } = {}) =>
  convertInboxItemToSupplierInvoice(
    { supabase: db.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log: createLogger('inbox-convert-registers-again-test') },
    'item-1',
    BODY,
    { emit: vi.fn().mockResolvedValue(undefined), ...options },
  )

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValue({ id: 'je-new' } as never)
})

describe('an inbox item whose supplier invoice was credited', () => {
  it('is registered again: the new verifikat gets a copy of the document, and the item names the new invoice', async () => {
    setUp()
    const outcome = await convert()
    expect(outcome.ok).toBe(true)

    expect(linkDocumentCopyToVoucher).toHaveBeenCalledWith(
      db.supabase,
      'company-1',
      'user-1',
      { document_id: 'doc-1', journal_entry_id: 'je-new' },
      expect.objectContaining({ linkBasis: expect.objectContaining({ link_basis: expect.any(String) }) }),
    )
    // The original stays on the credited verifikat: it is never linked again.
    expect(linkToJournalEntry).not.toHaveBeenCalled()
    expect(db.payloads('supplier_invoices', 'update')).toContainEqual({ document_id: 'copy-1' })
    expect(db.payloads('invoice_inbox_items', 'update')).toEqual([{ created_supplier_invoice_id: 'si-new' }])
    // The pointer is taken over only while it still names the credited invoice.
    expect(db.findCalls('invoice_inbox_items', 'eq')).toContainEqual(['created_supplier_invoice_id', 'si-credited'])
  })

  it('is asked for again when the first claim failed and the invoice stays, from the credited invoice only', async () => {
    setUp({ firstClaimFails: true })
    db.setTable('supplier_invoices', (chain) => (has(chain, 'delete') ? TIMED_OUT : supplierInvoices('credited')(chain)))
    expect(await convert()).toEqual({ ok: false, code: 'SI_CREATE_KEPT_UNBOOKED', details: { supplier_invoice_id: 'si-new' } })
    expect(db.payloads('invoice_inbox_items', 'update')).toEqual([{ created_supplier_invoice_id: 'si-new' }, { created_supplier_invoice_id: 'si-new' }])
    // Or itself: the first claim can land and its answer be lost.
    expect(db.findCalls('invoice_inbox_items', 'or')).toEqual([['created_supplier_invoice_id.eq.si-credited,created_supplier_invoice_id.eq.si-new']])
    // It holds the item, so its booking gets an underlag of its own.
    expect(archiveDocumentCopy).toHaveBeenCalledWith(db.supabase, 'company-1', 'user-1', 'doc-1', 'supplier-invoice:si-new')
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })

  it('makes no copy of the document for an invoice that stays without rows: it is to be deleted', async () => {
    setUp()
    db.setTable('supplier_invoice_items', TIMED_OUT)
    db.setTable('supplier_invoices', (chain) => (has(chain, 'delete') ? TIMED_OUT : supplierInvoices('credited')(chain)))
    expect(await convert()).toMatchObject({ ok: false, code: 'SI_CREATE_KEPT_UNBOOKED', messageSv: expect.stringContaining('Ta bort den') })
    expect(archiveDocumentCopy).not.toHaveBeenCalled()
  })

  it('a copy that cannot be made leaves the registration standing, and says so', async () => {
    vi.mocked(linkDocumentCopyToVoucher).mockRejectedValueOnce(new Error('document copy: the source file failed its integrity check'))
    setUp()
    const outcome = await convert()
    expect(outcome).toMatchObject({ ok: true, warnings: [expect.objectContaining({ code: 'DOCUMENT_LINK_FAILED' })] })
    expect(db.payloads('supplier_invoices', 'update')).not.toContainEqual({ document_id: expect.any(String) })
    expect(db.payloads('invoice_inbox_items', 'update')).toEqual([{ created_supplier_invoice_id: 'si-new' }])
  })

  it('a company that books later gets a copy on no verifikat yet, for the booking to anchor', async () => {
    setUp({ settings: { accounting_method: 'accrual', vat_registered: true, defer_invoice_booking: true } })
    const outcome = await convert()
    expect(outcome.ok).toBe(true)
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
    expect(archiveDocumentCopy).toHaveBeenCalledWith(db.supabase, 'company-1', 'user-1', 'doc-1', 'supplier-invoice:si-new')
    expect(linkDocumentCopyToVoucher).not.toHaveBeenCalled()
    expect(db.payloads('supplier_invoices', 'update')).toContainEqual({ document_id: 'copy-floating' })
  })

  it('a registration whose verifikat cannot post gives the item back to the credited invoice, and takes its own invoice out', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(null as never)
    setUp()
    expect(await convert()).toMatchObject({ ok: false, code: 'SI_CREATE_NO_FISCAL_PERIOD' })
    expect(db.payloads('invoice_inbox_items', 'update')).toEqual([
      { created_supplier_invoice_id: 'si-new' },
      { created_supplier_invoice_id: 'si-credited' },
    ])
    // Given back only while it names the invoice taken out, or nothing.
    expect(db.findCalls('invoice_inbox_items', 'or')).toEqual([['created_supplier_invoice_id.eq.si-new,created_supplier_invoice_id.is.null']])
    expect(db.findCalls('supplier_invoices', 'delete')).toHaveLength(1)
  })

  it('the dry run says it registers the underlag again, with a copy, and writes nothing', async () => {
    setUp()
    const outcome = await convert({ dryRun: true })
    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (!outcome.ok || !outcome.dryRun) return
    expect(outcome.preview.registers_again).toEqual({ released_supplier_invoice_id: 'si-credited', copies_document: true })
    expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
    expect(linkDocumentCopyToVoucher).not.toHaveBeenCalled()
  })
})

describe('an inbox item whose kreditfaktura was reversed by hand', () => {
  it('is refused as already converted: the registration books the purchase again', async () => {
    setUp({ creditVerifikat: 'reversed' })
    const outcome = await convert()
    expect(outcome).toMatchObject({ ok: false, code: 'INBOX_ITEM_ALREADY_CONVERTED', details: { supplier_invoice_id: 'si-credited' } })
    expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
  })
})

describe('an inbox item whose supplier invoice still stands', () => {
  it('is refused as already converted, and nothing is written', async () => {
    setUp({ creditedStatus: 'approved' })
    const outcome = await convert()
    expect(outcome).toMatchObject({ ok: false, code: 'INBOX_ITEM_ALREADY_CONVERTED', details: { supplier_invoice_id: 'si-credited' } })
    expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
    expect(db.payloads('invoice_inbox_items', 'update')).toEqual([])
  })
})

// The engine can throw after the verifikat was posted (the answer was lost, or
// the read of the posted entry failed), so the books are asked before the
// invoice goes: the same rule as the create door's (undoFailedRegistration).
describe('a registration whose booking step threw', () => {
  const storno = vi.spyOn(postingPort, 'reverseJournalEntry')

  function bookingThrows(registrationLookup: { data?: unknown; error?: unknown }) {
    setUp()
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockRejectedValueOnce(new Error('engine boom'))
    db.setTable('journal_entries', (chain) =>
      has(chain, 'eq', 'source_type', 'supplier_invoice_registered') ? registrationLookup : { data: [{ id: 'je-cn', status: 'posted' }] },
    )
    storno.mockResolvedValue({ id: 'je-storno' } as never)
  }
  const itemUpdates = () => db.payloads('invoice_inbox_items', 'update')

  it('with no verifikat in the books: the invoice goes and the item is given back', async () => {
    bookingThrows({ data: null })
    expect(await convert()).toMatchObject({ ok: false, code: 'SI_CREATE_FAILED' })
    expect(db.findCalls('supplier_invoices', 'delete')).toHaveLength(1)
    expect(storno).not.toHaveBeenCalled()
    expect(itemUpdates()).toEqual([{ created_supplier_invoice_id: 'si-new' }, { created_supplier_invoice_id: 'si-credited' }])
  })

  it('with an invoice that could not be deleted: it is kept, and so is the item', async () => {
    bookingThrows({ data: null })
    db.setTable('supplier_invoices', (chain) =>
      has(chain, 'delete') ? { error: { code: '57014', message: 'canceling statement due to statement timeout' } } : supplierInvoices('credited')(chain),
    )
    expect(await convert()).toMatchObject({ ok: false, code: 'SI_CREATE_KEPT_UNBOOKED', details: { supplier_invoice_id: 'si-new' } })
    expect(itemUpdates()).toEqual([{ created_supplier_invoice_id: 'si-new' }])
    expect(archiveDocumentCopy).toHaveBeenCalledWith(db.supabase, 'company-1', 'user-1', 'doc-1', 'supplier-invoice:si-new')
  })

  it('with the verifikat posted: it is stornoed, the invoice kept as reversed, and the item given back', async () => {
    bookingThrows({ data: { id: 'je-posted' } })
    expect(await convert()).toMatchObject({ ok: false, code: 'SI_CREATE_FAILED' })
    expect(db.findCalls('supplier_invoices', 'delete')).toHaveLength(0)
    expect(storno).toHaveBeenCalledWith(expect.objectContaining({ entryId: 'je-posted', reversalDate: '2026-03-02' }))
    expect(db.payloads('supplier_invoices', 'update')).toContainEqual(expect.objectContaining({ status: 'reversed' }))
    expect(itemUpdates()).toEqual([{ created_supplier_invoice_id: 'si-new' }, { created_supplier_invoice_id: 'si-credited' }])
  })

  it('with a storno that failed: the invoice is kept on its verifikat, and so is the item', async () => {
    bookingThrows({ data: { id: 'je-posted' } })
    storno.mockRejectedValue(new Error('storno failed'))
    expect(await convert()).toMatchObject({ ok: false, code: 'SI_CREATE_KEPT_UNBOOKED', details: { supplier_invoice_id: 'si-new' } })
    expect(db.findCalls('supplier_invoices', 'delete')).toHaveLength(0)
    expect(db.payloads('supplier_invoices', 'update')).toContainEqual({ registration_journal_entry_id: 'je-posted' })
    // Its own copy of the underlag: the original stays on the credited verifikat.
    expect(archiveDocumentCopy).toHaveBeenCalledWith(db.supabase, 'company-1', 'user-1', 'doc-1', 'supplier-invoice:si-new')
    expect(itemUpdates()).toEqual([{ created_supplier_invoice_id: 'si-new' }])
  })

  it('with a storno that landed although it threw: the invoice is retired as after any storno', async () => {
    bookingThrows({ data: { id: 'je-posted' } })
    storno.mockRejectedValue(new Error('the answer was lost'))
    db.setTable('journal_entries', (chain) =>
      has(chain, 'eq', 'id', 'je-posted')
        ? { data: { status: 'reversed' } }
        : has(chain, 'eq', 'source_type', 'supplier_invoice_registered')
          ? { data: { id: 'je-posted' } }
          : { data: [{ id: 'je-cn', status: 'posted' }] },
    )
    expect(await convert()).toMatchObject({ ok: false, code: 'SI_CREATE_FAILED' })
    expect(db.payloads('supplier_invoices', 'update')).toContainEqual(expect.objectContaining({ status: 'reversed' }))
    expect(db.payloads('supplier_invoices', 'update')).not.toContainEqual({ registration_journal_entry_id: 'je-posted' })
    expect(itemUpdates()).toEqual([{ created_supplier_invoice_id: 'si-new' }, { created_supplier_invoice_id: 'si-credited' }])
  })

  it.each([
    ['was refused', TIMED_OUT],
    ['took no row', { data: [] }],
  ])('with a storno the invoice is not marked after, because the write %s: the item is kept, so it is not registered beside it', async (_why, answer) => {
    bookingThrows({ data: { id: 'je-posted' } })
    db.setTable('supplier_invoices', (chain) =>
      chain.some((c) => c.method === 'update' && (c.args[0] as { status?: string }).status === 'reversed')
        ? answer
        : supplierInvoices('credited')(chain),
    )
    expect(await convert()).toMatchObject({ ok: false, code: 'SI_CREATE_KEPT_UNBOOKED', details: { supplier_invoice_id: 'si-new' } })
    expect(itemUpdates()).toEqual([{ created_supplier_invoice_id: 'si-new' }])
  })

  it('with books that could not be read: the invoice and the item are kept, and the answer says so', async () => {
    bookingThrows({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    expect(await convert()).toMatchObject({
      ok: false,
      code: 'SI_CREATE_KEPT_UNBOOKED',
      details: { supplier_invoice_id: 'si-new' },
    })
    expect(db.findCalls('supplier_invoices', 'delete')).toHaveLength(0)
    expect(storno).not.toHaveBeenCalled()
    // Its own copy of the underlag: the original stays on the credited verifikat.
    expect(archiveDocumentCopy).toHaveBeenCalledWith(db.supabase, 'company-1', 'user-1', 'doc-1', 'supplier-invoice:si-new')
    expect(itemUpdates()).toEqual([{ created_supplier_invoice_id: 'si-new' }])
  })
})
