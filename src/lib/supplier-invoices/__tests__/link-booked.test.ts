import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, type TableMockResult } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { NO_ATTEST_POLICY, type AttestPolicy } from '../attest-policy'
import { linkSupplierInvoiceToBookedVoucher, supplierInvoiceBookedVouchers } from '../link-booked'

const anchor = vi.hoisted(() => vi.fn())
vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({ anchorSupplierInvoiceDocument: anchor }))
const loadPolicy = vi.hoisted(() => vi.fn())
vi.mock('../attest-policy-read', () => ({ loadAttestPolicy: loadPolicy }))

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const INVOICE_ID = '33333333-3333-4333-8333-333333333333'
const VOUCHER_ID = '44444444-4444-4444-8444-444444444444'
const LINK_RPC = 'rpc:link_supplier_invoice_registration_voucher'

type Row = Record<string, unknown>

/** Registered unbooked, with other accounts on its rows than the verifikat books. */
const invoice = (overrides: Row = {}): Row => ({
  id: INVOICE_ID,
  company_id: COMPANY_ID,
  user_id: USER_ID,
  supplier_id: 'supplier-1',
  status: 'registered',
  is_credit_note: false,
  is_self_billed: false,
  currency: 'SEK',
  total: 10000,
  total_sek: null,
  exchange_rate: null,
  supplier_invoice_number: '7781',
  payment_reference: null,
  arrival_number: 12,
  invoice_date: '2026-03-02',
  registration_journal_entry_id: null,
  approved_at: null,
  default_dimensions: {},
  updated_at: '2026-03-02T09:00:00.123456+00:00',
  items: [{ dimensions: {} }],
  ...overrides,
})

const entry = (overrides: Row = {}): Row => ({
  id: VOUCHER_ID,
  company_id: COMPANY_ID,
  voucher_series: 'D',
  voucher_number: 45,
  entry_date: '2026-03-02',
  description: 'Leverantörsfaktura 7781 Leverantören AB',
  status: 'posted',
  source_type: 'import',
  source_id: null,
  ...overrides,
})

/** A rättelse of `original`: it names no invoice, whatever the original books. */
const corrects = (original: string, overrides: Row = {}): Row =>
  entry({ source_type: 'correction', correction_of_id: original, ...overrides })

const toLines = (entryId: string, lines: Row[]): Row[] =>
  lines.map((line, index) => ({
    id: `${entryId}-${index}`,
    journal_entry_id: entryId,
    sort_order: index,
    currency: 'SEK',
    line_description: null,
    dimensions: {},
    debit_amount: 0,
    credit_amount: 0,
    ...line,
  }))

/** Dr 6110 8 000 / Dr 2641 2 000 / Cr 2440 10 000. */
const purchaseLines = (entryId = VOUCHER_ID, { scale = 1, cost = {} }: { scale?: number; cost?: Row } = {}): Row[] =>
  toLines(entryId, [
    { account_number: '6110', debit_amount: 8000 * scale, ...cost },
    { account_number: '2641', debit_amount: 2000 * scale },
    { account_number: '2440', credit_amount: 10000 * scale },
  ])

/** purchaseLines the other way: a storno in an SIE file, or a kreditfaktura. */
const purchaseBackLines = (entryId: string, cost = '6110'): Row[] =>
  toLines(entryId, [
    { account_number: '2440', debit_amount: 10000 },
    { account_number: cost, credit_amount: 8000 },
    { account_number: '2641', credit_amount: 2000 },
  ])

/** Dr 1930 10 000 / Cr 2440 10 000: the supplier paid money back. */
const refundLines = (entryId = VOUCHER_ID): Row[] =>
  toLines(entryId, [
    { account_number: '1930', debit_amount: 10000 },
    { account_number: '2440', credit_amount: 10000 },
  ])

interface Tables {
  invoices?: Row[]
  entries?: Row[]
  lines?: Row[]
  method?: string
  linked?: TableMockResult
}

function books(tables: Tables = {}) {
  const writes: { table: string; method: string; row: unknown }[] = []
  const entries = tables.entries ?? [entry()]
  const lines = tables.lines ?? purchaseLines()
  const mock = createRowsMockSupabase(
    {
      supplier_invoices: tables.invoices ?? [invoice()],
      company_settings: [{ company_id: COMPANY_ID, accounting_method: tables.method ?? 'accrual' }],
      journal_entries: entries,
      journal_entry_lines: lines,
    },
    writes,
  )
  mock.setTable('rpc:get_entries_with_account_lines', (chain) => {
    const args = chain[0].args[0] as { p_company_id: string; p_start: string; p_end: string; p_accounts: string[]; p_statuses: string[] }
    return {
      data: entries
        .filter((e) => e.company_id === args.p_company_id && args.p_statuses.includes(String(e.status)))
        .filter((e) => String(e.entry_date) >= args.p_start && String(e.entry_date) <= args.p_end)
        .map((e) => ({
          ...e,
          lines: lines.filter((l) => l.journal_entry_id === e.id && args.p_accounts.includes(String(l.account_number))),
        }))
        .filter((e) => e.lines.length > 0),
    }
  })
  mock.setTable(LINK_RPC, tables.linked ?? { data: null })
  const ctx = { supabase: mock.supabase as never, companyId: COMPANY_ID, userId: USER_ID, log: createLogger('test') }
  return { ...mock, ctx, writes }
}

const link = (state: ReturnType<typeof books>) => linkSupplierInvoiceToBookedVoucher(state.ctx, INVOICE_ID, VOUCHER_ID)

/** What the one write there is was asked to store, or undefined when nothing was written. */
const written = (state: ReturnType<typeof books>) => {
  expect(state.writes).toEqual([])
  return state.findCall(LINK_RPC, 'rpc')?.[0]
}

const policy = (overrides: Partial<AttestPolicy> = {}): AttestPolicy => ({ ...NO_ATTEST_POLICY, enabled: true, ...overrides })

beforeEach(() => {
  vi.clearAllMocks()
  loadPolicy.mockResolvedValue(NO_ATTEST_POLICY)
})

describe('linkSupplierInvoiceToBookedVoucher', () => {
  it("links the verifikat with its rows and amounts in one write, and hangs the invoice's document on it", async () => {
    const state = books()
    expect(await link(state)).toEqual({ ok: true, journalEntryId: VOUCHER_ID, voucher: 'D45' })

    const description = 'Leverantörsfaktura 7781 Leverantören AB'
    expect(written(state)).toEqual({
      p_company_id: COMPANY_ID,
      p_supplier_invoice_id: INVOICE_ID,
      p_journal_entry_id: VOUCHER_ID,
      p_lines: { [`${VOUCHER_ID}-0`]: {}, [`${VOUCHER_ID}-1`]: {}, [`${VOUCHER_ID}-2`]: {} },
      p_updated_at: '2026-03-02T09:00:00.123456+00:00',
      p_statuses: ['registered', 'approved', 'overdue'],
      p_subtotal: 8000,
      p_vat_amount: 2000,
      p_vat_treatment: 'standard_25',
      p_default_dimensions: {},
      p_rows: [
        { description, amount: 8000, account_number: '6110', dimensions: {} },
        { description, amount: 2000, account_number: '2641', dimensions: {} },
      ],
    })
    expect(anchor).toHaveBeenCalledWith(state.ctx.supabase, COMPANY_ID, INVOICE_ID)
  })

  it.each<[string, Tables, string]>([
    ['one that is not in the company', { invoices: [] }, 'SI_NOT_FOUND'],
    ['a booked one', { invoices: [invoice({ registration_journal_entry_id: 'je-other' })] }, 'SI_BOOK_ALREADY_BOOKED'],
    ['a kreditfaktura', { invoices: [invoice({ is_credit_note: true })] }, 'SI_BOOK_NOT_BOOKABLE'],
    ['a självfaktura', { invoices: [invoice({ is_self_billed: true })] }, 'SI_BOOK_NOT_BOOKABLE'],
    ['one under a VAT registration in another country', { invoices: [invoice({ vat_registration_id: 'reg-nl' })] }, 'SI_BOOK_NOT_BOOKABLE'],
    [
      'one with a periodised row',
      { invoices: [invoice({ items: [{ dimensions: {}, accrual_period_start: '2026-03-01', accrual_period_end: '2027-02-28' }] })] },
      'SI_BOOK_NOT_BOOKABLE',
    ],
    ['a paid one', { invoices: [invoice({ status: 'paid' })] }, 'SI_BOOK_INVALID_STATUS'],
    ['one under kontantmetoden', { method: 'cash' }, 'SI_REGISTER_CASH_METHOD'],
    ['one in another currency', { invoices: [invoice({ currency: 'EUR' })] }, 'SI_REGISTER_FOREIGN_CURRENCY'],
    [
      'one whose own registration stands though it names none',
      { entries: [entry(), entry({ id: 'je-own', source_type: 'supplier_invoice_registered', source_id: INVOICE_ID })] },
      'SI_BOOK_ALREADY_BOOKED',
    ],
  ])('refuses %s and writes nothing', async (_what, tables, code) => {
    const state = books(tables)
    expect(await link(state)).toMatchObject({ ok: false, code })
    expect(written(state)).toBeUndefined()
  })

  it.each<[string, Tables, string]>([
    ['of another company', { entries: [entry({ company_id: 'other' })] }, 'SI_REGISTER_VOUCHER_NOT_FOUND'],
    ['reversed by a storno', { entries: [entry({ status: 'reversed' })] }, 'SI_REGISTER_VOUCHER_NOT_POSTED'],
    ['that is the opening balance', { entries: [entry({ source_type: 'opening_balance' })] }, 'SI_REGISTER_OPENING_BALANCE'],
    ['of another amount', { lines: purchaseLines(VOUCHER_ID, { scale: 2 }) }, 'SI_REGISTER_AMOUNT_MISMATCH'],
    ["that books the supplier's refund", { lines: refundLines() }, 'SI_REGISTER_VOUCHER_NOT_PURCHASE'],
    [
      'another supplier invoice is linked to',
      { invoices: [invoice(), invoice({ id: 'si-other', registration_journal_entry_id: VOUCHER_ID })] },
      'SI_REGISTER_VOUCHER_TAKEN',
    ],
    [
      'that Accounted posted for another supplier invoice, which names none',
      { entries: [entry({ source_type: 'supplier_invoice_registered', source_id: 'si-other' })] },
      'SI_REGISTER_VOUCHER_TAKEN',
    ],
    [
      "that corrects another supplier invoice's, of a year locked since",
      { entries: [corrects('je-locked'), entry({ id: 'je-locked', entry_date: '2025-12-10', source_type: 'supplier_invoice_registered', source_id: 'si-other' })] },
      'SI_REGISTER_VOUCHER_TAKEN',
    ],
    [
      'that corrects a rättelse another supplier invoice is linked to',
      {
        invoices: [invoice(), invoice({ id: 'si-other', registration_journal_entry_id: 'je-second' })],
        entries: [corrects('je-second'), corrects('je-first', { id: 'je-second', entry_date: '2025-12-20' }), entry({ id: 'je-first', entry_date: '2025-12-10' })],
      },
      'SI_REGISTER_VOUCHER_TAKEN',
    ],
    ['that corrects one that cannot be found', { entries: [corrects('je-gone')] }, 'SI_REGISTER_VOUCHER_TAKEN'],
  ])('refuses a verifikat %s and writes nothing', async (_what, tables, code) => {
    const state = books(tables)
    expect(await link(state)).toMatchObject({ ok: false, code })
    expect(written(state)).toBeUndefined()
  })

  it('says that the invoice or the verifikat was changed, not that it was booked', async () => {
    expect(await link(books({ linked: { data: 'SI_BOOK_CONFLICT' } }))).toMatchObject({
      ok: false,
      code: 'SI_BOOK_CONFLICT',
      messageSv: expect.stringContaining('ändrades samtidigt'),
      messageEn: expect.any(String),
    })
    expect(anchor).not.toHaveBeenCalled()
  })

  it.each(['SI_REGISTER_VOUCHER_TAKEN', 'SI_REGISTER_VOUCHER_NOT_POSTED'])(
    'passes on %s when something changed since the read',
    async (code) => {
      expect(await link(books({ linked: { data: code } }))).toEqual({ ok: false, code })
      expect(anchor).not.toHaveBeenCalled()
    },
  )

  it('throws when the write fails', async () => {
    await expect(link(books({ linked: { error: { message: 'no', code: '42501' } } }))).rejects.toThrow()
    expect(anchor).not.toHaveBeenCalled()
  })

  describe('where a project decides the förattest', () => {
    const onProject = [{ dimensions: { '6': 'P1' } }]
    const byProject = policy({ project_attesters: { P1: ['user-1'] } })

    it('refuses the link that would take the förattest away', async () => {
      loadPolicy.mockResolvedValue(byProject)
      const state = books({ invoices: [invoice({ items: onProject })] })
      expect(await link(state)).toMatchObject({
        ok: false,
        code: 'SI_BOOK_NOT_BOOKABLE',
        messageSv: expect.stringContaining('Attestera fakturan först'),
        messageEn: expect.any(String),
      })
      expect(written(state)).toBeUndefined()
    })

    // Each project has its own förattestant, and one without a project has a third.
    const everyProject = policy({ project_attesters: { P1: ['user-1'], P2: ['user-2'] }, pre_attesters: ['user-3'] })
    const bookedOn = (...projects: string[]) =>
      toLines(VOUCHER_ID, [
        ...projects.map((project) => ({ account_number: '6110', debit_amount: 8000 / projects.length, dimensions: { '6': project } })),
        { account_number: '2641', debit_amount: 2000 },
        { account_number: '2440', credit_amount: 10000 },
      ])
    const attested = { approved_at: '2026-03-03T10:00:00Z' }

    // An attested invoice is asked about no more, so attesting it first would not help.
    it.each<[string, Tables]>([
      ['an attested invoice to one on another project', { invoices: [invoice({ items: onProject, ...attested })], lines: bookedOn('P2') }],
      ['an attested invoice to one that also books another project', { invoices: [invoice({ items: onProject, ...attested })], lines: bookedOn('P1', 'P2') }],
      ['an attested invoice to one without a project', { invoices: [invoice({ items: onProject, ...attested })] }],
      ['an attested invoice without a project to one on a project', { invoices: [invoice(attested)], lines: bookedOn('P1') }],
      ['an invoice that waits for its attest to one on another project', { invoices: [invoice({ items: onProject })], lines: bookedOn('P2') }],
    ])('refuses to link %s, whose förattestant was never asked', async (_what, tables) => {
      loadPolicy.mockResolvedValue(everyProject)
      const state = books(tables)
      expect(await link(state)).toMatchObject({
        ok: false,
        code: 'SI_BOOK_NOT_BOOKABLE',
        messageSv: expect.stringContaining('Ge verifikatets rader samma projekt som fakturans'),
        messageEn: expect.stringContaining('the same project as the invoice'),
      })
      expect(written(state)).toBeUndefined()
    })

    // The rest of the verifikat is no purchase on another project, or on none.
    it.each<[string, Row[]]>([
      ['the moms', []],
      [
        'an öresutjämning',
        [
          { account_number: '3740', debit_amount: 0.4 },
          { account_number: '6110', credit_amount: 0.4, dimensions: { '6': 'P1' } },
        ],
      ],
      [
        'a beskattningsunderlag against its motkonto',
        [
          { account_number: '4535', debit_amount: 8000 },
          { account_number: '4598', credit_amount: 8000 },
        ],
      ],
    ])('links an attested invoice to one on its project that books %s on none', async (_what, rest) => {
      loadPolicy.mockResolvedValue(everyProject)
      const state = books({ invoices: [invoice({ items: onProject, ...attested })], lines: [...bookedOn('P1'), ...toLines(`${VOUCHER_ID}-rest`, rest).map((line) => ({ ...line, journal_entry_id: VOUCHER_ID }))] })
      expect(await link(state)).toMatchObject({ ok: true })
    })

    it('links an invoice that waits for its attest to one that also books another project, which is then asked too', async () => {
      loadPolicy.mockResolvedValue(everyProject)
      expect(await link(books({ invoices: [invoice({ items: onProject })], lines: bookedOn('P1', 'P2') }))).toMatchObject({ ok: true })
    })

    it.each<[string, Tables, AttestPolicy]>([
      [
        'the verifikat books the same project',
        { invoices: [invoice({ items: onProject })], lines: purchaseLines(VOUCHER_ID, { cost: { dimensions: { '6': 'P1' } } }) },
        byProject,
      ],
      ['the invoice is attested', { invoices: [invoice({ items: onProject, approved_at: '2026-03-03T10:00:00Z' })] }, byProject],
      ['the policy is off', { invoices: [invoice({ items: onProject })] }, { ...byProject, enabled: false }],
      ['the invoice is under the attest limit', { invoices: [invoice({ items: onProject })] }, { ...byProject, threshold_amount: 50000 }],
      ['the supplier never needs attest', { invoices: [invoice({ items: onProject })] }, { ...byProject, supplier_rules: { 'supplier-1': 'never' } }],
      ['no project has förattestanter', { invoices: [invoice({ items: onProject })] }, policy({ pre_attesters: ['user-1'] })],
    ])('links when %s', async (_what, tables, attestPolicy) => {
      loadPolicy.mockResolvedValue(attestPolicy)
      expect(await link(books(tables))).toMatchObject({ ok: true })
    })
  })
})

describe('supplierInvoiceBookedVouchers', () => {
  const find = (state: ReturnType<typeof books>) => supplierInvoiceBookedVouchers(state.ctx.supabase, COMPANY_ID, INVOICE_ID)
  const ids = (found: Awaited<ReturnType<typeof find>>) =>
    found.ok ? found.candidates.map((candidate) => candidate.journal_entry_id) : found

  it('offers the verifikat with the whole amount on 244x, the one that names the invoice first', async () => {
    const found = await find(
      books({
        entries: [entry({ id: 'je-unnamed', voucher_number: 44, description: 'Inköp' }), entry()],
        lines: [...purchaseLines('je-unnamed'), ...purchaseLines()],
      }),
    )
    expect(ids(found)).toEqual([VOUCHER_ID, 'je-unnamed'])
    expect(found).toMatchObject({
      candidates: [
        { label: 'D45', entry_date: '2026-03-02', description: 'Leverantörsfaktura 7781 Leverantören AB', warnings: [] },
        { label: 'D44', warnings: [{ message_sv: expect.any(String), message_en: expect.any(String) }] },
      ],
    })
  })

  it('finds a skuld split over several lines', async () => {
    const lines = toLines(VOUCHER_ID, [
      { account_number: '6110', debit_amount: 10000 },
      { account_number: '2440', credit_amount: 6000 },
      { account_number: '2440', credit_amount: 4000 },
    ])
    expect(ids(await find(books({ lines })))).toEqual([VOUCHER_ID])
  })

  it('offers a verifikat an integration posted as a registration of no invoice', async () => {
    expect(ids(await find(books({ entries: [entry({ source_type: 'supplier_invoice_registered', source_id: null })] })))).toEqual([VOUCHER_ID])
  })

  it("does not take Accounted's ankomstnummer in the verifikat's text for the invoice's number", async () => {
    const found = await find(books({ invoices: [invoice({ supplier_invoice_number: null, arrival_number: 7781 })] }))
    expect(found).toMatchObject({
      candidates: [{ warnings: [{ message_sv: expect.stringContaining('har inget fakturanummer att jämföra med verifikation D45') }] }],
    })
  })

  it('leaves out what the link would refuse', async () => {
    const others = [
      entry({ id: 'je-ib', source_type: 'opening_balance' }),
      entry({ id: 'je-bokslut', source_type: 'year_end' }),
      entry({ id: 'je-own', source_type: 'supplier_invoice_registered', source_id: 'si-2' }),
      entry({ id: 'je-reversed', status: 'reversed' }),
      entry({ id: 'je-moved-storno' }),
      entry({ id: 'je-other-company', company_id: 'other' }),
      entry({ id: 'je-taken' }),
      corrects('je-2025', { id: 'je-corrected' }),
      corrects('je-gone', { id: 'je-corrects-unknown' }),
      entry({ id: 'je-old', entry_date: '2025-06-01' }),
      entry({ id: 'je-paid-in-it' }),
    ]
    const found = await find(
      books({
        invoices: [
          invoice(),
          invoice({ id: 'si-other', registration_journal_entry_id: 'je-taken' }),
          // Its verifikat was corrected after its year was locked, and it still names the original.
          invoice({ id: 'si-2025', registration_journal_entry_id: 'je-2025' }),
        ],
        entries: [
          ...others,
          entry({ id: 'je-2025', entry_date: '2025-06-02' }),
          // In a later period, so its original is still posted.
          entry({ id: 'je-storno', source_type: 'storno', reverses_id: 'je-moved-storno', entry_date: '2027-01-02' }),
          entry({ id: 'je-refund' }),
          entry(),
        ],
        lines: [
          ...others.flatMap((other) => purchaseLines(String(other.id))),
          // Booked and paid in one verifikat: nothing is left on 2440.
          { ...purchaseLines('je-paid-in-it')[2], id: 'paid-1', debit_amount: 10000, credit_amount: 0 },
          { ...purchaseLines('je-paid-in-it')[2], id: 'paid-2', account_number: '1930' },
          ...refundLines('je-refund'),
          ...purchaseLines(),
        ],
      }),
    )
    expect(ids(found)).toEqual([VOUCHER_ID])
  })

  it('offers and links a rättelse of a verifikat no invoice names', async () => {
    const tables = { entries: [corrects('je-first'), entry({ id: 'je-first', status: 'reversed' })] }
    expect(ids(await find(books(tables)))).toEqual([VOUCHER_ID])
    expect(await link(books(tables))).toMatchObject({ ok: true, voucher: 'D45' })
  })

  describe('when a later verifikat has the same accounts and amounts the other way', () => {
    const withBack = (overrides: Row, { others = [], lines = purchaseBackLines('je-back') }: { others?: Row[]; lines?: Row[] } = {}) =>
      books({
        entries: [entry(), entry({ id: 'je-back', voucher_number: 46, description: 'Rättelse', ...overrides }), ...others],
        lines: [...purchaseLines(), ...lines, ...others.flatMap((other) => purchaseLines(String(other.id)))],
      })
    const warned = (found: Awaited<ReturnType<typeof find>>) =>
      found.ok ? found.candidates.map((candidate) => [candidate.journal_entry_id, candidate.warnings.map((warning) => warning.code)]) : found

    // An SIE file names no storno. A text gives the number the verifikat had in the old program, if any.
    it.each<[string, Row]>([
      ['of the same day', {}],
      ['of a later day that names it', { entry_date: '2026-03-20', description: 'Korrigering av ver.nr. D45' }],
      ['of a later day that gives its number without the series', { entry_date: '2026-03-20', description: 'Korrigering av ver.nr. 45' }],
      ['of a later day that names another number', { entry_date: '2026-03-20', description: 'Korrigering av ver.nr. D44' }],
      ['long after the invoice', { entry_date: '2026-09-15', voucher_number: 310 }],
      ['of a later year, whose numbers start again', { entry_date: '2026-07-15', voucher_number: 3 }],
      ['of another series the same day', { voucher_series: 'A', voucher_number: 3 }],
      ['that says kreditfaktura', { entry_date: '2026-03-20', description: 'Kreditfaktura 99' }],
      ['typed by hand', { source_type: 'manual' }],
    ])('says that it can have been taken out by one %s', async (_what, overrides) => {
      expect(warned(await find(withBack(overrides)))).toEqual([[VOUCHER_ID, ['LINK_TAKEN_BACK']]])
    })

    it.each<[string, Row, Row[]?]>([
      ['booked before it the same day', { voucher_number: 44 }],
      ['dated before it, with a later number', { entry_date: '2026-02-27' }],
      ['of the year before, whose numbers went higher', { entry_date: '2025-10-01', voucher_number: 251 }],
      ['of an earlier day in another series', { voucher_series: 'A', entry_date: '2026-02-27' }],
      ['on another cost account', {}, purchaseBackLines('je-back', '5410')],
      ['that is a kreditfaktura registered here, which names its own invoice', { source_type: 'supplier_credit_note', source_id: 'si-credit' }],
    ])('says nothing of one %s', async (_what, overrides, lines) => {
      expect(warned(await find(withBack(overrides, { lines })))).toEqual([[VOUCHER_ID, []]])
    })

    it('says which verifikat it is, of what day and with what text', async () => {
      const found = await find(withBack({ entry_date: '2026-03-20', description: 'Korrigering av ver.nr. D45' }))
      expect(found).toMatchObject({
        candidates: [
          {
            warnings: [
              {
                message_sv: 'Verifikation D45 kan vara rättad av D46 (2026-03-20, Korrigering av ver.nr. D45), med samma konton och belopp åt andra hållet. I så fall ska fakturan inte kopplas till D45.',
                message_en: 'Verifikat D45 may have been corrected by D46 (2026-03-20, Korrigering av ver.nr. D45), with the same accounts and amounts the other way. If so, do not link the invoice to D45.',
              },
            ],
          },
        ],
      })
    })

    it('names the first three of several, and counts the rest', async () => {
      const backs = Array.from({ length: 5 }, (_, index) => entry({ id: `je-back-${index}`, voucher_number: 50 - index, entry_date: '2026-03-20', description: '' }))
      const found = await find(books({ entries: [entry(), ...backs], lines: [...purchaseLines(), ...backs.flatMap((back) => purchaseBackLines(String(back.id)))] }))
      expect(found).toMatchObject({
        candidates: [
          {
            warnings: [
              {
                message_sv: expect.stringContaining('av D46 (2026-03-20), D47 (2026-03-20), D48 (2026-03-20) eller 2 till, med'),
                message_en: expect.stringContaining('by D46 (2026-03-20), D47 (2026-03-20), D48 (2026-03-20) or 2 more, with'),
              },
            ],
          },
        ],
      })
    })

    it('is said of every one of the same amount booked before it, whichever it names, and of none after', async () => {
      const others = [
        entry({ id: 'je-other-invoice', voucher_number: 44, description: 'Leverantörsfaktura 7781' }),
        entry({ id: 'je-again', voucher_number: 47, entry_date: '2026-03-21' }),
      ]
      expect(warned(await find(withBack({ entry_date: '2026-03-20', description: 'Korrigering av ver.nr. D44' }, { others })))).toEqual([
        ['je-other-invoice', ['LINK_TAKEN_BACK']],
        [VOUCHER_ID, ['LINK_TAKEN_BACK']],
        ['je-again', []],
      ])
    })

    it('offers the one booked again the same day before the one that was taken out', async () => {
      expect(warned(await find(withBack({}, { others: [entry({ id: 'je-again', voucher_number: 47 })] })))).toEqual([
        ['je-again', []],
        [VOUCHER_ID, ['LINK_TAKEN_BACK']],
      ])
    })
  })

  it('says that the invoice has to be attested first when the link would take its förattest away', async () => {
    loadPolicy.mockResolvedValue(policy({ project_attesters: { P1: ['user-1'] } }))
    const items = [{ dimensions: { '6': 'P1' } }]
    const tables = {
      entries: [entry(), entry({ id: 'je-on-project' })],
      lines: [...purchaseLines(), ...purchaseLines('je-on-project', { cost: { dimensions: { '6': 'P1' } } })],
    }
    // The one that keeps the förattest is offered first.
    expect(await find(books({ ...tables, invoices: [invoice({ items })] }))).toMatchObject({
      candidates: [
        { journal_entry_id: 'je-on-project', warnings: [] },
        { journal_entry_id: VOUCHER_ID, warnings: [{ code: 'LINK_PRE_ATTEST', message_sv: expect.stringContaining('Attestera fakturan först'), message_en: expect.any(String) }] },
      ],
    })
    expect(await find(books({ invoices: [invoice({ items, approved_at: '2026-03-03T10:00:00Z' })] }))).toMatchObject({ candidates: [{ warnings: [] }] })
  })

  it('says that a verifikat on a project whose förattestant was never asked cannot be linked to an attested invoice', async () => {
    loadPolicy.mockResolvedValue(policy({ project_attesters: { P1: ['user-1'], P2: ['user-2'] } }))
    const invoices = [invoice({ items: [{ dimensions: { '6': 'P1' } }], approved_at: '2026-03-03T10:00:00Z' })]
    expect(await find(books({ invoices, lines: purchaseLines(VOUCHER_ID, { cost: { dimensions: { '6': 'P2' } } }) }))).toMatchObject({
      candidates: [{ warnings: [{ code: 'LINK_PRE_ATTEST', message_sv: expect.stringContaining('Ge verifikatets rader samma projekt'), message_en: expect.any(String) }] }],
    })
  })

  it('answers an empty list when no verifikat carries the amount', async () => {
    expect(await find(books({ entries: [] }))).toEqual({ ok: true, candidates: [], more: 0 })
  })

  it('refuses the invoices the link refuses', async () => {
    expect(await find(books({ invoices: [invoice({ status: 'paid' })] }))).toMatchObject({ code: 'SI_BOOK_INVALID_STATUS' })
  })
})
