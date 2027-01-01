/**
 * A supplier's credit note for no whole registered invoice: returned crates, a
 * part of an invoice. gnubok_credit_supplier_invoice with the inbox
 * item alone stages it as a supplier invoice below zero, through the inbox
 * tool's own staging and the approval's own conversion run as a dry run, so
 * the verifikat below is the one the approval posts. gnubok_create_voucher
 * hands such a credit note over instead of booking it beside the
 * leverantörsreskontra. Against Postgres, through the approval and the
 * set-off: tests/tool-pg/supplier-credit-on-its-own.tool.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const reuse = vi.hoisted(() => ({ referenceReuseNotice: vi.fn() }))
vi.mock('@/lib/supplier-invoices/reference-reuse-notice', () => reuse)

import { tools } from '../server'

const ITEM = '77777777-7777-4777-8777-777777777777'
const INVOICE = '88888888-8888-4888-8888-888888888888'
const SUPPLIER = '99999999-9999-4999-8999-999999999999'

/** Returned crates, printed as a credit note is: every amount above zero. */
const CRATES = {
  documentKind: 'credit_note',
  supplier: { name: 'Dryck och Back AB', organizationNumber: '5566778899' },
  invoice: { invoiceNumber: 'K-778', invoiceDate: '2026-09-18', currency: 'SEK' },
  totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
  lineItems: [{ description: 'Returbackar', quantity: 10, unitPrice: 100, lineTotal: 1000, vatRate: 25 }],
}

const invoiceRow = (overrides: Record<string, unknown> = {}) => ({
  id: INVOICE,
  supplier_id: SUPPLIER,
  supplier_invoice_number: '10234',
  arrival_number: 12,
  invoice_date: '2026-09-01',
  status: 'registered',
  currency: 'SEK',
  total: 10000,
  supplier: { name: 'Dryck och Back AB' },
  ...overrides,
})

type Call = { method: string; args: unknown[] }
/** A table of these rows: one for .single()/.maybeSingle(), else the list. */
const rows = (...list: Array<Record<string, unknown>>) => (calls: Call[]) =>
  calls.some((call) => call.method === 'single' || call.method === 'maybeSingle') ? { data: list[0] ?? null } : { data: list }

function books(opts: {
  reading?: Record<string, unknown>
  settings?: Record<string, unknown>
  /** The supplier's registered invoices the credit note could credit. */
  invoices?: Array<Record<string, unknown>>
} = {}) {
  return createTableMockSupabase({
    invoice_inbox_items: rows({
      id: ITEM,
      company_id: 'company-1',
      status: 'received',
      kind_hint: null,
      matched_supplier_id: SUPPLIER,
      created_supplier_invoice_id: null,
      document_id: 'doc-1',
      extracted_data: opts.reading ?? CRATES,
    }),
    suppliers: rows({
      id: SUPPLIER,
      name: 'Dryck och Back AB',
      supplier_type: 'swedish_business',
      default_expense_account: '4010',
      default_payment_terms: 30,
    }),
    company_settings: rows({ accounting_method: 'accrual', defer_invoice_booking: false, vat_registered: true, entity_type: 'aktiebolag', ...opts.settings }),
    supplier_invoices: rows(...(opts.invoices ?? [])),
    chart_of_accounts: rows(
      ...['1930', '2440', '2641', '4010', '5410'].map((account_number) => ({ account_number, is_active: true, default_vat_treatment: null, default_vat_rate: null })),
    ),
    fiscal_periods: rows({ id: 'period-1', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }),
    document_attachments: rows({ id: 'doc-1', journal_entry_id: null }),
    pending_operations: (calls) => (calls.some((call) => call.method === 'insert') ? { data: { id: 'op-1' } } : { data: [] }),
  })
}

const credit = tools.find((tool) => tool.name === 'gnubok_credit_supplier_invoice')!
const voucher = tools.find((tool) => tool.name === 'gnubok_create_voucher')!

interface Answer {
  staged: boolean
  dry_run?: boolean
  message: string
  preview: Record<string, unknown>
  next?: { description: string; tool?: string; args?: Record<string, unknown> }
}
const call = async (db: ReturnType<typeof books>, args: Record<string, unknown> = {}) =>
  (await credit.execute({ inbox_item_id: ITEM, ...args }, 'company-1', 'user-1', db.supabase as never)) as Answer
const staged = (db: ReturnType<typeof books>) =>
  db.payloads('pending_operations', 'insert').map((payload) => (Array.isArray(payload) ? payload[0] : payload)) as Array<{
    operation_type: string
    title: string
    params: Record<string, unknown>
    preview_data: Record<string, unknown>
  }>

beforeEach(() => {
  vi.clearAllMocks()
  reuse.referenceReuseNotice.mockResolvedValue(null)
})

describe('gnubok_credit_supplier_invoice with the inbox item alone', () => {
  it('stages the credit note below zero, and its card says the verifikat in kronor', async () => {
    const db = books()
    const answer = await call(db)
    expect(answer.staged).toBe(true)

    const [proposal] = staged(db)
    expect(proposal).toMatchObject({
      operation_type: 'create_supplier_invoice_from_inbox',
      title: 'Leverantörskreditfaktura: K-778 (Dryck och Back AB)',
      params: {
        own_credit: true,
        inbox_item_id: ITEM,
        supplier_id: SUPPLIER,
        invoice_date: '2026-09-18',
        subtotal: -1000,
        vat_amount: -250,
        total: -1250,
        items: [{ account_number: '4010', line_total: -1000, vat_rate: 0.25, vat_amount: -250 }],
      },
    })
    // Dr leverantörsskulder, Cr the cost and the ingående moms (ML 17 kap. 22 §).
    const entry = proposal!.preview_data.journal_entry as { entry_date: string; lines: Array<Record<string, unknown>> }
    expect(entry.entry_date).toBe('2026-09-18')
    expect(
      entry.lines
        .map((line) => [line.account_number, line.debit_amount, line.credit_amount])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      ['2440', 1250, 0],
      ['2641', 0, 250],
      ['4010', 0, 1000],
    ])
    expect(answer.next).toMatchObject({ tool: 'gnubok_set_off_supplier_credit' })
  })

  it('a printed minus reads the same, and credit_date moves it', async () => {
    const db = books({ reading: { ...CRATES, totals: { subtotal: -1000, vatAmount: -250, total: -1250 } } })
    await call(db, { credit_date: '2026-09-20' })
    expect(staged(db)[0]!.params).toMatchObject({ own_credit: true, invoice_date: '2026-09-20', total: -1250 })
  })

  it('a part of an invoice is registered on its own, and the set-off starts with that invoice', async () => {
    const db = books({
      reading: { ...CRATES, invoice: { ...CRATES.invoice, creditedInvoiceNumber: '10234' } },
      invoices: [invoiceRow()],
    })
    const answer = await call(db)
    expect(staged(db)[0]!.params).toMatchObject({ own_credit: true, total: -1250 })
    expect(answer.preview.credit_target).toMatchObject({ status: 'partial', invoice: { supplier_invoice_id: INVOICE } })
    expect(answer.next!.description).toContain('10234')
  })

  it('a credit note for one whole invoice is not: it is handed back with that invoice', async () => {
    const db = books({
      reading: { ...CRATES, invoice: { ...CRATES.invoice, creditedInvoiceNumber: '10234' } },
      invoices: [invoiceRow({ total: 1250 })],
    })
    const answer = await call(db)
    expect(answer).toMatchObject({
      staged: false,
      next: { tool: 'gnubok_credit_supplier_invoice', args: { supplier_invoice_id: INVOICE, inbox_item_id: ITEM } },
    })
    expect(staged(db)).toEqual([])
  })

  it('an invoice credited already is never credited a second time', async () => {
    const db = books({
      reading: { ...CRATES, invoice: { ...CRATES.invoice, creditedInvoiceNumber: '10234' } },
      invoices: [invoiceRow({ status: 'credited' })],
    })
    const answer = await call(db)
    expect(answer.staged).toBe(false)
    expect(answer.message).toMatch(/already credited/)
    expect(staged(db)).toEqual([])
  })

  it('kontantmetoden and another currency keep their own verifikat', async () => {
    for (const db of [
      books({ settings: { accounting_method: 'cash' } }),
      books({ reading: { ...CRATES, invoice: { ...CRATES.invoice, currency: 'EUR' } } }),
    ]) {
      const answer = await call(db)
      expect(answer.staged).toBe(false)
      expect(answer.next).toBeUndefined()
      expect(answer.message).toContain('gnubok_create_voucher')
      expect(staged(db)).toEqual([])
    }
  })

  it('a company that books its invoices later gets no verifikat promised', async () => {
    const db = books({ settings: { defer_invoice_booking: true } })
    const answer = await call(db)
    expect(answer.staged).toBe(true)
    expect(answer.preview).toMatchObject({ will_post_journal_entry: false })
    expect(answer.preview).not.toHaveProperty('journal_entry')
    expect(answer.next!.description).toContain('gnubok_book_supplier_invoice')
  })

  it('an ordinary invoice is never registered below zero', async () => {
    const db = books({ reading: { ...CRATES, documentKind: 'supplier_invoice' } })
    await expect(call(db)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(staged(db)).toEqual([])
  })

  it('what the approval would refuse is refused before it is staged, naming the account', async () => {
    const noYear = books()
    noYear.setTable('fiscal_periods', rows())
    await expect(call(noYear)).rejects.toMatchObject({ code: 'SI_CREATE_NO_FISCAL_PERIOD' })
    const noAccount = books()
    await expect(call(noAccount, { line_overrides: [{ line_number: 1, account_number: '4012' }] })).rejects.toMatchObject({
      code: 'ACCOUNTS_NOT_IN_CHART',
      message: expect.stringContaining('4012'),
    })
    expect([...staged(noYear), ...staged(noAccount)]).toEqual([])
  })

  it('dry_run stages nothing', async () => {
    const db = books()
    expect(await call(db, { dry_run: true })).toMatchObject({ staged: false, dry_run: true, preview: { total: -1250 } })
    expect(staged(db)).toEqual([])
  })

  it('takes the overrides of the inbox tool, and refuses them beside an invoice: that credit mirrors it', async () => {
    const db = books()
    await call(db, { line_overrides: [{ line_number: 1, account_number: '5410' }], notes: 'Returbackar september' })
    expect(staged(db)[0]!.params).toMatchObject({ notes: 'Returbackar september', items: [{ account_number: '5410' }] })

    const whole = books()
    await expect(call(whole, { supplier_invoice_id: INVOICE, dry_run: true })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('dry_run') })
    expect(whole.tables()).toEqual([])
  })

  it('a deduction share on a line is refused with the way to write the line', async () => {
    const db = books()
    await expect(call(db, { line_overrides: [{ line_number: 1, vat_deduction_share: 0.5 }] })).rejects.toMatchObject({
      code: 'SI_CREATE_INVALID_INPUT',
      message: expect.stringContaining('as two lines'),
    })
  })
})

describe('gnubok_create_voucher with a supplier credit note from the inbox', () => {
  const REFERENCED = { ...CRATES, invoice: { ...CRATES.invoice, creditedInvoiceNumber: '10234' } }
  /** Dr leverantörsskulder against the cost and the moms: the credit note booked by hand. */
  const BY_HAND = [
    { account_number: '2440', debit_amount: 1250 },
    { account_number: '4010', credit_amount: 1000 },
    { account_number: '2641', credit_amount: 250 },
  ]
  const book = async (db: ReturnType<typeof books>, lines: Array<Record<string, unknown>> = BY_HAND) =>
    (await voucher.execute(
      // The open invoice it would settle is asked about after this door, as for any verifikat.
      { entry_date: '2026-09-18', description: 'Kreditfaktura K-778', inbox_item_id: ITEM, lines, acknowledged_warnings: ['OPEN_INVOICE_COVERS_POSTING'] },
      'company-1',
      'user-1',
      db.supabase as never,
    )) as Answer

  it('stages nothing and names the tool that also puts the credit in the leverantörsreskontra', async () => {
    const db = books()
    const answer = await book(db)
    expect(answer).toMatchObject({
      staged: false,
      next: { tool: 'gnubok_credit_supplier_invoice', args: { inbox_item_id: ITEM } },
    })
    expect(answer.message).toContain('leaves the credit out of the leverantörsreskontra')
    expect(staged(db)).toEqual([])
  })

  it('a credit note for a whole invoice: that invoice, when the credit goes through', async () => {
    const original = invoiceRow({
      total: 1250,
      total_sek: 1250,
      subtotal: 1000,
      vat_amount: 250,
      vat_treatment: 'standard_25',
      reverse_charge: false,
      is_credit_note: false,
      registration_journal_entry_id: 'entry-1',
      supplier: { id: SUPPLIER, name: 'Dryck och Back AB', supplier_type: 'swedish_business' },
      items: [{ sort_order: 0, description: 'Backar', quantity: 1, unit_price: 1000, line_total: 1000, account_number: '4010', vat_rate: 0.25, vat_amount: 250 }],
    })
    const db = books({ reading: REFERENCED, invoices: [original] })
    expect(await book(db)).toMatchObject({
      staged: false,
      next: { tool: 'gnubok_credit_supplier_invoice', args: { supplier_invoice_id: INVOICE, inbox_item_id: ITEM } },
    })

    // Rows that do not add up to the invoice: Kreditera refuses it and says to book a verifikat.
    const noRows = books({ reading: REFERENCED, invoices: [{ ...original, items: [] }] })
    expect((await book(noRows)).staged).toBe(true)
  })

  it('an invoice credited already is not credited again by hand', async () => {
    const db = books({ reading: REFERENCED, invoices: [invoiceRow({ status: 'credited' })] })
    const answer = await book(db)
    expect(answer.staged).toBe(false)
    expect(answer.message).toMatch(/already credited/)
  })

  it('stages as before what no tool registers: kontantmetoden and another currency', async () => {
    for (const db of [
      books({ settings: { accounting_method: 'cash' } }),
      books({ reading: { ...CRATES, invoice: { ...CRATES.invoice, currency: 'EUR' }, totals: { subtotal: 100, vatAmount: 25, total: 125 } } }),
    ]) {
      expect((await book(db)).staged).toBe(true)
      expect(staged(db)[0]!.operation_type).toBe('create_voucher')
    }
  })

  it('stages as before a verifikat that moves no skuld: the refund on the bank row', async () => {
    const db = books()
    const refund = [{ account_number: '1930', debit_amount: 1250 }, ...BY_HAND.slice(1)]
    expect((await book(db, refund)).staged).toBe(true)
  })
})
