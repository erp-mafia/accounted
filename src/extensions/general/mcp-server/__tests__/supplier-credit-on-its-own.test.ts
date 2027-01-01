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
import { packageOffRefusal, packageStartRefusal } from '@/lib/modules/package-gate'
import { createRowsMockSupabase } from '@/tests/helpers'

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
  company_id: 'company-1',
  supplier_id: SUPPLIER,
  supplier_invoice_number: '10234',
  arrival_number: 12,
  invoice_date: '2026-09-01',
  status: 'registered',
  currency: 'SEK',
  total: 10000,
  is_credit_note: false,
  supplier: { name: 'Dryck och Back AB' },
  ...overrides,
})

/** What Kreditera leaves: the invoice credited, and its kreditfaktura in magnitudes. */
const credited = (number: string, total = 1250) => [
  invoiceRow({ status: 'credited', total }),
  invoiceRow({ id: 'credit-1', supplier_invoice_number: number, invoice_date: '2026-09-10', status: 'credited', is_credit_note: true, total, credited_invoice_id: INVOICE }),
]

function books(opts: {
  reading?: Record<string, unknown>
  item?: Record<string, unknown>
  settings?: Record<string, unknown>
  /** The supplier's registered invoices the credit note could credit. */
  invoices?: Array<Record<string, unknown>>
} = {}) {
  const row = (columns: Record<string, unknown>) => ({ company_id: 'company-1', ...columns })
  return createRowsMockSupabase({
    invoice_inbox_items: [
      row({
        id: ITEM,
        status: 'received',
        kind_hint: null,
        matched_supplier_id: SUPPLIER,
        created_supplier_invoice_id: null,
        document_id: 'doc-1',
        extracted_data: opts.reading ?? CRATES,
        ...opts.item,
      }),
    ],
    suppliers: [
      row({ id: SUPPLIER, name: 'Dryck och Back AB', supplier_type: 'swedish_business', default_expense_account: '4010', default_payment_terms: 30 }),
    ],
    company_settings: [
      row({ accounting_method: 'accrual', defer_invoice_booking: false, vat_registered: true, entity_type: 'aktiebolag', ...opts.settings }),
    ],
    supplier_invoices: opts.invoices ?? [],
    chart_of_accounts: ['1930', '2440', '2641', '4010', '5410', '5615'].map((account_number) =>
      row({ account_number, is_active: true, default_vat_treatment: null, default_vat_rate: null }),
    ),
    fiscal_periods: [row({ id: 'period-1', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null })],
    document_attachments: [row({ id: 'doc-1', journal_entry_id: null })],
    pending_operations: [],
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
    // With the date it was asked for.
    expect((await call(db, { credit_date: '2026-09-20' })).next!.args).toEqual({ supplier_invoice_id: INVOICE, inbox_item_id: ITEM, credit_date: '2026-09-20' })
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

  it('the same credit note registered already is refused, whatever it was registered through', async () => {
    for (const invoices of [
      credited('K-778'),
      credited('k-778'),
      [invoiceRow({ supplier_invoice_number: 'K-778', total: -1250, status: 'registered' })],
    ]) {
      const db = books({ invoices })
      await expect(call(db)).rejects.toMatchObject({
        code: 'SI_CREATE_DUPLICATE_INVOICE_NUMBER',
        details: { existing: { id: invoices[invoices.length - 1]!.id } },
      })
      expect(staged(db)).toEqual([])
    }
  })

  it('a registered credit of the same amount is said to the approver, and stops nothing', async () => {
    const db = books({ invoices: credited('KREDIT-10234') })
    expect((await call(db)).staged).toBe(true)
    expect(staged(db)[0]!.preview_data.compliance_warning).toMatch(/redan en kreditfaktura på samma belopp: KREDIT-10234, 2026-09-10/)
  })

  it('an invoice that only shares its amount stops nothing either, and the approver is told', async () => {
    const db = books({ invoices: [invoiceRow({ total: 1250 })] })
    expect((await call(db)).staged).toBe(true)
    expect(staged(db)[0]!.preview_data.compliance_warning).toMatch(/Faktura 10234 från leverantören har samma belopp/)
  })

  it('a reference to an invoice that is not registered is said, not matched to another one', async () => {
    for (const invoices of [
      [invoiceRow({ total: 1250 })],
      [invoiceRow({ total: 1250 }), invoiceRow({ id: 'invoice-2', supplier_invoice_number: '10200', invoice_date: '2026-08-01', total: 1250 })],
    ]) {
      const db = books({ reading: { ...CRATES, invoice: { ...CRATES.invoice, creditedInvoiceNumber: '9001' } }, invoices })
      expect((await call(db)).preview.credit_target).toMatchObject({ status: 'none', invoice: null })
      const note = staged(db)[0]!.preview_data.compliance_warning
      expect(note).toMatch(/hänvisar till faktura 9001, som inte finns/)
      expect(note).toContain(`Samma belopp har faktura ${invoices.map((row) => row.supplier_invoice_number).join(', ')}.`)
    }
  })

  it('a credit note without a number is never numbered by an invoice that only shares its amount', async () => {
    const db = books({ reading: { ...CRATES, invoice: { ...CRATES.invoice, invoiceNumber: null } }, invoices: [invoiceRow({ total: 1250 })] })
    await expect(call(db)).rejects.toMatchObject({
      code: 'SI_CREATE_INVALID_INPUT',
      // A document without a number has one way left.
      remediation: { description: expect.stringContaining('gnubok_create_voucher') },
    })
    expect(staged(db)).toEqual([])
  })

  it('a date that is not the document\'s, or is before the invoice, is said to the approver', async () => {
    const db = books({
      reading: { ...CRATES, invoice: { ...CRATES.invoice, creditedInvoiceNumber: '10234' } },
      invoices: [invoiceRow()],
    })
    const answer = await call(db, { credit_date: '2026-08-20' })
    expect(answer.preview.credit_date_source).toBe('input')
    const note = staged(db)[0]!.preview_data.compliance_warning
    expect(note).toMatch(/Krediten dateras 2026-08-20\. På kreditfakturan står 2026-09-18/)
    expect(note).toMatch(/före fakturan den gäller \(2026-09-01\)/)
  })

  it('a locked date is said when it is staged: the approval would be refused', async () => {
    const db = books({ settings: { bookkeeping_locked_through: '2026-09-30' } })
    expect((await call(db)).message).toContain('PERIOD LOCKED: 2026-09-18')
  })

  it('a credit note booked by hand already is refused, also when the company books its invoices later', async () => {
    for (const settings of [{}, { defer_invoice_booking: true }]) {
      const db = books({ settings, item: { created_journal_entry_id: 'entry-9' } })
      db.setTable('journal_entries', { data: { id: 'entry-9', status: 'posted' } })
      await expect(call(db)).rejects.toMatchObject({ code: 'INBOX_ITEM_ALREADY_BOOKED', message: expect.stringContaining('this credit note') })
      expect(staged(db)).toEqual([])
    }
  })

  it('a document sent in as a receipt is a credit note when its reading says so', async () => {
    const db = books({ item: { kind_hint: 'receipt' } })
    expect((await call(db)).staged).toBe(true)
    expect(staged(db)[0]!.params).toMatchObject({ own_credit: true, total: -1250 })
  })

  it('a credited car lease that takes back all its moms is noted, as the invoice is', async () => {
    const db = books()
    const answer = await call(db, { line_overrides: [{ line_number: 1, account_number: '5615' }] })
    expect(answer.preview.personbil_full_vat).toMatchObject({ lines: [1], note: expect.stringMatching(/same share of the VAT as the hire deducted.*as two lines/) })
  })

  it('särskild löneskatt is refused with the verifikat that takes it back', async () => {
    const db = books()
    await expect(call(db, { line_overrides: [{ line_number: 1, apply_slp: true }] })).rejects.toMatchObject({
      message: expect.stringContaining('debit 2514, credit 7533'),
    })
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
    noYear.setTable('fiscal_periods', { data: null })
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
  const book = async (db: ReturnType<typeof books>, lines: Array<Record<string, unknown>> = BY_HAND, entryDate = '2026-09-18', keyScopes?: string[]) =>
    (await voucher.execute(
      {
        entry_date: entryDate,
        description: 'Kreditfaktura K-778',
        inbox_item_id: ITEM,
        lines,
        // The open invoice it would settle is asked about after this door, as for any verifikat.
        acknowledged_warnings: ['OPEN_INVOICE_COVERS_POSTING'],
        ...(keyScopes ? { __keyScopes: keyScopes } : {}),
      },
      'company-1',
      'user-1',
      db.supabase as never,
    )) as Answer

  /** An invoice, or with -1 a credit, that is booked with its rows: Kreditera takes it. */
  const booked = (sign: 1 | -1, columns: Record<string, unknown> = {}) => invoiceRow({
    total: sign * 1250,
    total_sek: sign * 1250,
    subtotal: sign * 1000,
    vat_amount: sign * 250,
    vat_treatment: 'standard_25',
    reverse_charge: false,
    registration_journal_entry_id: 'entry-1',
    supplier: { id: SUPPLIER, name: 'Dryck och Back AB', supplier_type: 'swedish_business' },
    items: [{ sort_order: 0, description: 'Backar', quantity: 1, unit_price: sign * 1000, line_total: sign * 1000, account_number: '4010', vat_rate: 0.25, vat_amount: sign * 250 }],
    ...columns,
  })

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
    const line = { sort_order: 0, description: 'Backar', quantity: 1, unit_price: 1000, line_total: 1000, account_number: '4010', vat_rate: 0.25, vat_amount: 250 }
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
      items: [line],
    })
    const db = books({ reading: REFERENCED, invoices: [original] })
    expect(await book(db)).toMatchObject({
      staged: false,
      next: { tool: 'gnubok_credit_supplier_invoice', args: { supplier_invoice_id: INVOICE, inbox_item_id: ITEM } },
    })

    // An invoice Kreditera can never credit keeps its verifikat: rows that do not add up to it, a currency
    // without a rate. Also when the credit note's own date is locked and the verifikat is dated after it.
    const EUR = { ...REFERENCED, invoice: { ...REFERENCED.invoice, currency: 'EUR' }, totals: { subtotal: 100, vatAmount: 25, total: 125 } }
    const LOCKED = { bookkeeping_locked_through: '2026-09-30' }
    for (const never of [
      { reading: REFERENCED, invoices: [{ ...original, items: [] }] },
      { reading: EUR, invoices: [{ ...original, currency: 'EUR', exchange_rate: null, total: 125, total_sek: null, subtotal: 100, vat_amount: 25, items: [{ ...line, unit_price: 100, line_total: 100, vat_amount: 25 }] }] },
    ]) {
      expect((await book(books(never))).staged).toBe(true)
      expect((await book(books({ ...never, settings: LOCKED }), BY_HAND, '2026-10-02')).staged).toBe(true)
    }

    // One it can credit is credited on the verifikat's date then, and only then: the moms belongs in the
    // credit note's own period.
    const handedOver = { supplier_invoice_id: INVOICE, inbox_item_id: ITEM }
    const open = await book(books({ reading: REFERENCED, invoices: [original] }), BY_HAND, '2026-10-02')
    expect(open.next!.args).toEqual(handedOver)
    const locked = await book(books({ reading: REFERENCED, invoices: [original], settings: LOCKED }), BY_HAND, '2026-10-02')
    expect(locked.next!.args).toEqual({ ...handedOver, credit_date: '2026-10-02' })
    expect(locked.message).toContain('credit_date 2026-10-02')
  })

  it('the agent\'s Kreditera says when the credit note may be registered on its own already', async () => {
    const OWN = '66666666-6666-4666-8666-666666666666'
    const own = booked(-1, { id: OWN, supplier_invoice_number: 'K-778', invoice_date: '2026-09-18' })
    const noteOn = async (supplierInvoiceId: string, invoices: Array<Record<string, unknown>>) => {
      const db = books({ invoices })
      const answer = (await credit.execute({ supplier_invoice_id: supplierInvoiceId }, 'company-1', 'user-1', db.supabase as never)) as Answer
      expect(answer.staged).toBe(true)
      return staged(db)[0]!.preview_data.compliance_warning
    }
    expect(await noteOn(INVOICE, [booked(1), own])).toMatch(/registrerad för sig: K-778, 2026-09-18/)
    expect(await noteOn(INVOICE, [booked(1)])).toBeUndefined()
    // Crediting that credit itself takes it back.
    expect(await noteOn(OWN, [own])).toBeUndefined()
  })

  it('an invoice credited already is not credited again by hand', async () => {
    const db = books({ reading: REFERENCED, invoices: [invoiceRow({ status: 'credited' })] })
    const answer = await book(db)
    expect(answer.staged).toBe(false)
    expect(answer.message).toMatch(/already credited/)
    expect(answer.message).not.toMatch(/ask the user to credit it/)
  })

  it.each([
    ['kontantmetoden', { settings: { accounting_method: 'cash' } }],
    ['another currency', { reading: { ...CRATES, invoice: { ...CRATES.invoice, currency: 'EUR' }, totals: { subtotal: 100, vatAmount: 25, total: 125 } } }],
    ['no number, and no invoice to number it by', { reading: { ...CRATES, invoice: { ...CRATES.invoice, invoiceNumber: null } } }],
    ['the package switched off', {}],
  ])('stages as before what no tool registers: %s', async (label, opts) => {
    if (label === 'the package switched off') {
      vi.mocked(packageStartRefusal).mockResolvedValueOnce(packageOffRefusal('supplier-invoices-and-payments', 'turned_off_by_company'))
    }
    const db = books(opts)
    expect(await book(db)).toMatchObject({ staged: true })
    expect(staged(db)[0]!.operation_type).toBe('create_voucher')
    expect(staged(db)[0]!.preview_data.compliance_warning).toBeUndefined()
  })

  it.each([
    ['kontantmetoden', { settings: { accounting_method: 'cash' } }, { total: 1250, currency: 'SEK', status: 'paid' }],
    ['another currency', { reading: { ...CRATES, invoice: { ...CRATES.invoice, currency: 'EUR' }, totals: { subtotal: 100, vatAmount: 25, total: 125 } } }, { total: 125, currency: 'EUR', status: 'registered' }],
  ])('says on its card which invoice it may be for, where no tool registers it: %s', async (_label, opts, invoice) => {
    const db = books({ ...opts, invoices: [invoiceRow(invoice)] })
    expect((await book(db)).message).toContain('10234')
    expect(staged(db)[0]!.preview_data.compliance_warning).toMatch(/Faktura 10234 från leverantören har samma belopp\. Gäller kreditfakturan den/)

    // Credited through Kreditera already: the card says that one.
    const done = books({ ...opts, invoices: credited('KREDIT-10234', invoice.total).map((row) => ({ ...row, currency: invoice.currency })) })
    expect((await book(done)).staged).toBe(true)
    expect(staged(done)[0]!.preview_data.compliance_warning).toMatch(/redan en kreditfaktura på samma belopp: KREDIT-10234/)
  })

  it.each([
    ['a part of an invoice', invoiceRow()],
    ['a whole invoice', booked(1)],
    ['an invoice credited already', invoiceRow({ status: 'credited' })],
  ])('names no supplier invoice to a key without suppliers:read: %s', async (_label, invoice) => {
    const ask = async (...scopes: string[]) =>
      await book(books({ reading: REFERENCED, invoices: [invoice] }), BY_HAND, '2026-09-18', ['bookkeeping:write', ...scopes])
    const answer = await ask()
    expect(answer).toMatchObject({
      staged: false,
      preview: { document_kind: 'credit_note' },
      next: { tool: 'gnubok_credit_supplier_invoice', args: { inbox_item_id: ITEM } },
    })
    expect(JSON.stringify(answer)).not.toMatch(new RegExp(`10234|Dryck|credit_target|${INVOICE}|${SUPPLIER}`))
    expect(JSON.stringify(await ask('suppliers:read'))).toMatch(/10234/)
  })

  it('nor on the card of a verifikat that is staged', async () => {
    const warning = async (...scopes: string[]) => {
      const db = books({ settings: { accounting_method: 'cash' }, invoices: [invoiceRow({ total: 1250, status: 'paid' })] })
      const answer = await book(db, BY_HAND, '2026-09-18', ['bookkeeping:write', ...scopes])
      expect(answer.staged).toBe(true)
      const card = staged(db)[0]!
      return { said: card.preview_data.compliance_warning, everything: JSON.stringify([answer, card]) }
    }
    const without = await warning()
    expect(without.said).toMatch(/^Underlaget är en kreditfaktura\. Kontrollera bland leverantörens fakturor/)
    expect(without.everything).not.toMatch(new RegExp(`10234|Dryck|${INVOICE}`))
    expect((await warning('suppliers:read')).said).toMatch(/Faktura 10234 från leverantören/)
  })

  it('stages as before a verifikat that moves no skuld: the refund on the bank row', async () => {
    const db = books()
    const refund = [{ account_number: '1930', debit_amount: 1250 }, ...BY_HAND.slice(1)]
    expect((await book(db, refund)).staged).toBe(true)
  })
})
