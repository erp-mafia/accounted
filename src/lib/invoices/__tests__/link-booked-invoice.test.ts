import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, type TableMockResult } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { invoiceBookedVouchers, linkInvoiceToBookedVoucher } from '../link-booked-invoice'

const anchor = vi.hoisted(() => vi.fn())
vi.mock('@/lib/core/documents/customer-invoice-underlag', () => ({ anchorCustomerInvoiceDocument: anchor }))

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const INVOICE_ID = '33333333-3333-4333-8333-333333333333'
const VOUCHER_ID = '44444444-4444-4444-8444-444444444444'
const CUSTOMER_ID = '55555555-5555-4555-8555-555555555555'

type Row = Record<string, unknown>
type Write = { table: string; method: string; row: unknown }

/** 1 000 kr with 25 % moms. */
const saleItem = (overrides: Row = {}): Row => ({
  id: 'item-1',
  invoice_id: INVOICE_ID,
  sort_order: 0,
  description: 'Konsulttimmar',
  quantity: 1,
  unit: 'st',
  unit_price: 1000,
  line_total: 1000,
  vat_rate: 25,
  vat_amount: 250,
  dimensions: {},
  ...overrides,
})

const invoice = (overrides: Row = {}): Row => ({
  id: INVOICE_ID,
  company_id: COMPANY_ID,
  customer_id: CUSTOMER_ID,
  invoice_number: '1042',
  invoice_date: '2026-03-02',
  due_date: '2026-04-01',
  status: 'sent',
  document_type: 'invoice',
  credited_invoice_id: null,
  currency: 'SEK',
  total: 1250,
  subtotal: 1000,
  vat_amount: 250,
  vat_treatment: 'standard_25',
  deduction_total: 0,
  journal_entry_id: null,
  items: [saleItem()],
  ...overrides,
})

const entry = (overrides: Row = {}): Row => ({
  id: VOUCHER_ID,
  company_id: COMPANY_ID,
  voucher_series: 'B',
  voucher_number: 7,
  entry_date: '2026-03-02',
  description: 'Kundfaktura 1042',
  status: 'posted',
  source_type: 'import',
  source_id: null,
  ...overrides,
})

/** `debits` against `credits`, by account: 1510 against 3001 and 2611 unless said. */
const saleLines = (
  entryId = VOUCHER_ID,
  debits: Array<[string, number]> = [['1510', 1250]],
  credits: Array<[string, number]> = [['3001', 1000], ['2611', 250]],
): Row[] =>
  [
    ...debits.map(([account_number, debit_amount]) => ({ account_number, debit_amount, credit_amount: 0 })),
    ...credits.map(([account_number, credit_amount]) => ({ account_number, debit_amount: 0, credit_amount })),
  ].map((line, index) => ({
    id: `${entryId}-${index}`,
    journal_entry_id: entryId,
    sort_order: index,
    currency: 'SEK',
    line_description: null,
    dimensions: {},
    ...line,
  }))

/** `onLink` runs when the link is written: what another session changed since the reads before it. */
function books(tables: { invoices?: Row[]; entries?: Row[]; lines?: Row[]; method?: string; onLink?: (entries: Row[], lines: Row[]) => void; onTakeBack?: () => TableMockResult } = {}) {
  const writes: Write[] = []
  const answer: TableMockResult = { data: [{ id: INVOICE_ID }] }
  const entries = tables.entries ?? [entry()]
  const lines = tables.lines ?? saleLines()
  const mock = createRowsMockSupabase(
    {
      invoices: tables.invoices ?? [invoice()],
      customers: [{ id: CUSTOMER_ID, company_id: COMPANY_ID, name: 'Kunden AB', email: null }],
      company_settings: [
        {
          company_id: COMPANY_ID,
          accounting_method: tables.method ?? 'accrual',
          entity_type: 'aktiebolag',
          invoice_prefix: null,
          next_invoice_number: 1043,
        },
      ],
      journal_entries: entries,
      journal_entry_lines: lines,
      invoice_payments: [],
    },
    writes,
    {
      answerWrite: ({ row }) => {
        if ((row as Row).journal_entry_id) tables.onLink?.(entries, lines)
        else if (tables.onTakeBack) return tables.onTakeBack()
        return answer
      },
    },
  )
  mock.setTable('rpc:get_entries_with_account_lines', (chain) => {
    const args = chain[0].args[0] as { p_start: string; p_end: string; p_accounts: string[]; p_statuses: string[] }
    return {
      data: entries
        .filter((e) => args.p_statuses.includes(String(e.status)))
        .filter((e) => String(e.entry_date) >= args.p_start && String(e.entry_date) <= args.p_end)
        .map((e) => ({
          ...e,
          lines: lines.filter((l) => l.journal_entry_id === e.id && args.p_accounts.includes(String(l.account_number))),
        }))
        .filter((e) => e.lines.length > 0),
    }
  })
  const ctx = { supabase: mock.supabase as never, companyId: COMPANY_ID, userId: USER_ID, log: createLogger('test') }
  return { ...mock, ctx, writes }
}

const link = (state: ReturnType<typeof books>) => linkInvoiceToBookedVoucher(state.ctx, INVOICE_ID, VOUCHER_ID)

beforeEach(() => vi.clearAllMocks())

describe('linkInvoiceToBookedVoucher', () => {
  it('writes the link and nothing else, and hangs the delivered PDF on the verifikat', async () => {
    const state = books()
    expect(await link(state)).toEqual({ ok: true, journalEntryId: VOUCHER_ID, voucher: 'B7' })
    expect(state.writes).toEqual([{ table: 'invoices', method: 'update', row: { journal_entry_id: VOUCHER_ID } }])
    expect(state.findCalls('invoices', 'is')).toContainEqual(['journal_entry_id', null])
    expect(anchor).toHaveBeenCalledWith(state.ctx.supabase, COMPANY_ID, INVOICE_ID, USER_ID)
  })

  it('does not take the link it has just written for that of another invoice', async () => {
    const own = invoice()
    expect(await link(books({ invoices: [own], onLink: () => { own.journal_entry_id = VOUCHER_ID } }))).toMatchObject({ ok: true })
  })

  it('links one whose kronor column was never filled, as the list offers it', async () => {
    const state = books({ invoices: [invoice({ total_sek: 0 })] })
    expect(await invoiceBookedVouchers(state.ctx.supabase, COMPANY_ID, INVOICE_ID)).toMatchObject({ ok: true, candidates: [{ journal_entry_id: VOUCHER_ID }] })
    expect(await link(state)).toMatchObject({ ok: true, voucher: 'B7' })
  })

  it.each([
    ['one that is not in the company', { invoices: [] }, 'INVOICE_NOT_FOUND'],
    ['a booked one', { invoices: [invoice({ journal_entry_id: 'je-other' })] }, 'INVOICE_BOOK_ALREADY_BOOKED'],
    ['a kreditfaktura', { invoices: [invoice({ credited_invoice_id: 'inv-0' })] }, 'INVOICE_BOOK_NOT_BOOKABLE'],
    ['a proforma', { invoices: [invoice({ document_type: 'proforma' })] }, 'INVOICE_BOOK_NOT_BOOKABLE'],
    ['one without a number of ours', { invoices: [invoice({ invoice_number: null })] }, 'INVOICE_BOOK_NOT_BOOKABLE'],
    ['a draft', { invoices: [invoice({ status: 'draft' })] }, 'INVOICE_BOOK_INVALID_STATUS'],
    ['one in another currency', { invoices: [invoice({ currency: 'EUR' })] }, 'INVOICE_REGISTER_FOREIGN_CURRENCY'],
    [
      'one with a periodised row',
      { invoices: [invoice({ items: [saleItem({ accrual_period_start: '2026-03-01', accrual_period_end: '2027-02-28' })] })] },
      'INVOICE_BOOK_NOT_BOOKABLE',
    ],
    ['one under kontantmetoden', { method: 'cash' }, 'INVOICE_REGISTER_CASH_METHOD'],
    [
      'one whose own sale stands though it names none',
      { entries: [entry(), entry({ id: 'je-own', source_type: 'invoice_created', source_id: INVOICE_ID })] },
      'INVOICE_BOOK_ALREADY_BOOKED',
    ],
  ])('refuses %s and writes nothing', async (_what, tables, code) => {
    const state = books(tables)
    expect(await link(state)).toMatchObject({ ok: false, code })
    expect(state.writes).toEqual([])
    expect(anchor).not.toHaveBeenCalled()
  })

  it.each([
    ['of another company', { entries: [entry({ company_id: 'other' })] }, 'INVOICE_REGISTER_VOUCHER_NOT_FOUND'],
    ['reversed by a storno', { entries: [entry({ status: 'reversed' })] }, 'INVOICE_REGISTER_VOUCHER_NOT_POSTED'],
    [
      'of a locked year, still posted, that a storno in a later period reverses',
      { entries: [entry(), entry({ id: 'je-storno', source_type: 'storno', reverses_id: VOUCHER_ID, entry_date: '2027-01-02' })] },
      'INVOICE_REGISTER_VOUCHER_NOT_POSTED',
    ],
    ['of another amount', { lines: saleLines(VOUCHER_ID, [['1510', 900]]) }, 'INVOICE_REGISTER_AMOUNT_MISMATCH'],
    [
      'another invoice is linked to',
      { invoices: [invoice(), invoice({ id: 'inv-other', invoice_number: '1041', journal_entry_id: VOUCHER_ID })] },
      'INVOICE_REGISTER_VOUCHER_TAKEN',
    ],
    [
      'that pays the customer back',
      { lines: saleLines(VOUCHER_ID, [['1510', 1250]], [['1930', 1250]]) },
      'INVOICE_REGISTER_VOUCHER_NOT_SALE',
    ],
    [
      'with the moms at another rate',
      { lines: saleLines(VOUCHER_ID, [['1510', 1250]], [['3002', 1000], ['2621', 250]]) },
      'INVOICE_REGISTER_VOUCHER_NOT_SALE',
    ],
    [
      'with a sale that carries no moms',
      { lines: saleLines(VOUCHER_ID, [['1510', 1250]], [['3004', 1250]]) },
      'INVOICE_REGISTER_VOUCHER_NOT_SALE',
    ],
    [
      'with part of the receivable on Skatteverket',
      { lines: saleLines(VOUCHER_ID, [['1510', 950], ['1513', 300]]) },
      'INVOICE_REGISTER_VOUCHER_NOT_SALE',
    ],
    [
      'that Accounted posted for another invoice, which names none',
      { entries: [entry({ source_type: 'invoice_created', source_id: 'inv-other' })] },
      'INVOICE_REGISTER_VOUCHER_TAKEN',
    ],
    [
      "that corrects another invoice's, of a year locked since",
      {
        entries: [
          entry({ source_type: 'correction', correction_of_id: 'je-locked' }),
          entry({ id: 'je-locked', entry_date: '2025-12-10', source_type: 'invoice_created', source_id: 'inv-other' }),
        ],
      },
      'INVOICE_REGISTER_VOUCHER_TAKEN',
    ],
    [
      'that corrects one another invoice is linked to',
      {
        invoices: [invoice(), invoice({ id: 'inv-other', invoice_number: '1041', journal_entry_id: 'je-locked' })],
        entries: [entry({ source_type: 'correction', correction_of_id: 'je-locked' }), entry({ id: 'je-locked', entry_date: '2025-12-10' })],
      },
      'INVOICE_REGISTER_VOUCHER_TAKEN',
    ],
    [
      'that puts the sale on 29xx',
      { lines: saleLines(VOUCHER_ID, [['1510', 1250]], [['2971', 1000], ['2611', 250]]) },
      'INVOICE_REGISTER_VOUCHER_NOT_SALE',
    ],
  ])('refuses a verifikat %s and writes nothing', async (_what, tables, code) => {
    const state = books(tables)
    expect(await link(state)).toMatchObject({ ok: false, code })
    expect(state.writes).toEqual([])
  })
})

describe('a verifikat changed while the link was written', () => {
  it.each<[string, (entries: Row[], lines: Row[]) => void, string]>([
    ['reversed, as by the undo of its import', (entries) => { entries[0].status = 'reversed' }, 'INVOICE_REGISTER_VOUCHER_NOT_POSTED'],
    ['corrected to a momsfri sale', (_entries, lines) => { lines.splice(1, 2, ...saleLines(VOUCHER_ID, [], [['3004', 1250]])) }, 'INVOICE_REGISTER_VOUCHER_NOT_SALE'],
    ['corrected to a receivable in EUR', (_entries, lines) => { lines[0].currency = 'EUR' }, 'INVOICE_REGISTER_FOREIGN_CURRENCY'],
    [
      'reversed by a storno in a later period, which leaves it posted',
      (entries) => { entries.push(entry({ id: 'je-storno', source_type: 'storno', reverses_id: VOUCHER_ID, entry_date: '2027-01-02' })) },
      'INVOICE_REGISTER_VOUCHER_NOT_POSTED',
    ],
  ])('takes the link back when it was %s', async (_what, onLink, code) => {
    const state = books({ onLink })
    expect(await link(state)).toMatchObject({ ok: false, code })
    expect(state.writes.map((write) => write.row)).toEqual([{ journal_entry_id: VOUCHER_ID }, { journal_entry_id: null }])
    // Only the link just written, never one another door has set since.
    const takeBack = state.calls.findIndex(({ table, method, args }) => table === 'invoices' && method === 'update' && (args[0] as Row).journal_entry_id === null)
    expect(state.calls.slice(takeBack + 1, takeBack + 4).map(({ args }) => args)).toEqual([['id', INVOICE_ID], ['company_id', COMPANY_ID], ['journal_entry_id', VOUCHER_ID]])
    expect(anchor).not.toHaveBeenCalled()
  })

  it('tries the take-back twice, and fails when the link still stands', async () => {
    const failed = { error: { message: 'connection reset', code: '08006' } }
    const state = books({ onLink: (entries) => { entries[0].status = 'reversed' }, onTakeBack: () => failed })
    await expect(link(state)).rejects.toMatchObject({ code: '08006' })
    expect(state.writes.map((write) => write.row)).toEqual([{ journal_entry_id: VOUCHER_ID }, { journal_entry_id: null }, { journal_entry_id: null }])
  })

  it('takes the link back when the verifikat cannot be read again, so a retry is not refused as booked', async () => {
    const state: ReturnType<typeof books> = books({
      onLink: () => state.setTable('journal_entry_lines', { error: { message: 'canceling statement due to statement timeout', code: '57014' } }),
    })
    await expect(link(state)).rejects.toMatchObject({ code: '57014' })
    expect(state.writes.map((write) => write.row)).toEqual([{ journal_entry_id: VOUCHER_ID }, { journal_entry_id: null }])
    expect(anchor).not.toHaveBeenCalled()
  })
})

describe('invoiceBookedVouchers', () => {
  const find = (state: ReturnType<typeof books>) => invoiceBookedVouchers(state.ctx.supabase, COMPANY_ID, INVOICE_ID)
  const ids = (found: Awaited<ReturnType<typeof find>>) =>
    found.ok ? found.candidates.map((candidate) => candidate.journal_entry_id) : found

  it('offers the verifikat with the whole amount on 151x, and none another invoice holds or Accounted booked', async () => {
    const others = [
      entry({ id: 'je-ib', source_type: 'opening_balance' }),
      entry({ id: 'je-own', source_type: 'invoice_created', source_id: 'inv-2' }),
      entry({ id: 'je-taken' }),
      entry({ id: 'je-corrected', source_type: 'correction', correction_of_id: 'je-2025' }),
    ]
    const found = await find(
      books({
        invoices: [invoice(), invoice({ id: 'inv-other', invoice_number: '1041', journal_entry_id: 'je-taken' })],
        entries: [...others, entry({ id: 'je-2025', entry_date: '2025-06-02', source_type: 'invoice_created', source_id: 'inv-3' }), entry()],
        lines: [...others.flatMap((other) => saleLines(String(other.id))), ...saleLines()],
      }),
    )
    expect(found).toEqual({
      ok: true,
      candidates: [
        { journal_entry_id: VOUCHER_ID, label: 'B7', entry_date: '2026-03-02', description: 'Kundfaktura 1042', warnings: [] },
      ],
      more: 0,
    })
  })

  it("finds a ROT sale by both debtors' shares, and not a sale of the customer's share alone", async () => {
    const rot = saleItem({ deduction_type: 'rot', labor_cost: 1000, deduction_amount: 300 })
    const found = await find(
      books({
        invoices: [invoice({ deduction_total: 300, items: [rot] })],
        entries: [entry(), entry({ id: 'je-share-only' }), entry({ id: 'je-no-share' })],
        lines: [
          ...saleLines(VOUCHER_ID, [['1510', 950], ['1513', 300]]),
          ...saleLines('je-share-only', [['1510', 950]]),
          ...saleLines('je-no-share'),
        ],
      }),
    )
    expect(ids(found)).toEqual([VOUCHER_ID])
  })

  it('finds and links a sale booked in whole kronor, with the öre on 3740', async () => {
    const tables = {
      invoices: [invoice({ total: 1249.75, subtotal: 999.8, vat_amount: 249.95, items: [saleItem({ unit_price: 999.8, line_total: 999.8, vat_amount: 249.95 })] })],
      lines: saleLines(VOUCHER_ID, [['1510', 1250]], [['3001', 999.8], ['2611', 249.95], ['3740', 0.25]]),
    }
    expect(await find(books(tables))).toMatchObject({ candidates: [{ journal_entry_id: VOUCHER_ID, warnings: [] }] })
    expect(await link(books(tables))).toMatchObject({ ok: true })
  })

  it('finds and links a sale whose moms was rounded on the sum, not per row', async () => {
    const row = saleItem({ unit_price: 33.33, line_total: 33.33, vat_amount: 8.33 })
    const tables = {
      invoices: [invoice({ total: 124.98, subtotal: 99.99, vat_amount: 24.99, items: [row, { ...row, id: 'item-2' }, { ...row, id: 'item-3' }] })],
      lines: saleLines(VOUCHER_ID, [['1510', 125]], [['3001', 99.99], ['2611', 25], ['3740', 0.01]]),
    }
    // The öre is said: a kreditfaktura reverses the invoice's own moms.
    expect(await find(books(tables))).toMatchObject({
      candidates: [{ journal_entry_id: VOUCHER_ID, warnings: [{ code: 'LINK_VAT_AMOUNT', message_sv: expect.stringMatching(/bokför 25\skr i moms, men fakturan har 24,99\skr/), message_en: expect.any(String) }] }],
    })
    expect(await link(books(tables))).toMatchObject({ ok: true })
  })

  it('finds and links a sale with a rabatt on an account of its own', async () => {
    const rabatt = saleItem({ id: 'item-2', unit_price: -100, line_total: -100, vat_amount: -25, revenue_account: '3731' })
    const tables = {
      invoices: [invoice({ total: 1125, subtotal: 900, vat_amount: 225, items: [saleItem(), rabatt] })],
      lines: saleLines(VOUCHER_ID, [['1510', 1125], ['3731', 100]], [['3001', 1000], ['2611', 225]]),
    }
    expect(await find(books(tables))).toMatchObject({ candidates: [{ journal_entry_id: VOUCHER_ID, warnings: [] }] })
    expect(await link(books(tables))).toMatchObject({ ok: true })
  })

  it('leaves out a sale whose receivable is booked in another currency, which the link refuses', async () => {
    const lines = saleLines().map((line) => (line.account_number === '1510' ? { ...line, currency: 'EUR', amount_in_currency: 110 } : line))
    expect(ids(await find(books({ lines })))).toEqual([])
    expect(await link(books({ lines }))).toMatchObject({ ok: false, code: 'INVOICE_REGISTER_FOREIGN_CURRENCY' })
  })

  it('refuses moms that is off by more than the rounding of the rows', async () => {
    const lines = saleLines(VOUCHER_ID, [['1510', 1250]], [['3001', 1000.03], ['2611', 249.97]])
    expect(ids(await find(books({ lines })))).toEqual([])
  })

  it('says that a receivable on another 151x account stays there when the invoice is paid', async () => {
    expect(await find(books({ lines: saleLines(VOUCHER_ID, [['1511', 1250]]) }))).toMatchObject({
      candidates: [{ warnings: [{ code: 'LINK_RECEIVABLE_ACCOUNT', message_sv: expect.stringContaining('på 1511'), message_en: expect.any(String) }] }],
    })
  })

  it('leaves out a verifikat that books another kind of sale', async () => {
    const found = await find(
      books({
        entries: [entry({ id: 'je-refund' }), entry({ id: 'je-other-rate' }), entry({ id: 'je-export' }), entry()],
        lines: [
          ...saleLines('je-refund', [['1510', 1250]], [['1930', 1250]]),
          ...saleLines('je-other-rate', [['1510', 1250]], [['3002', 1116.07], ['2621', 133.93]]),
          ...saleLines('je-export', [['1510', 1250]], [['3305', 1250]]),
          ...saleLines(),
        ],
      }),
    )
    expect(ids(found)).toEqual([VOUCHER_ID])
  })

  it("offers a momsfri sale on an account of the company's own, and not one that states another kind of sale", async () => {
    const momsfri = invoice({
      total: 1000,
      vat_amount: 0,
      vat_treatment: 'exempt',
      items: [saleItem({ vat_rate: 0, vat_amount: 0 })],
    })
    const found = await find(
      books({
        invoices: [momsfri],
        entries: [entry({ id: 'je-export' }), entry({ id: 'je-taxed' }), entry({ id: 'je-own-account' }), entry()],
        lines: [
          ...saleLines('je-export', [['1510', 1000]], [['3305', 1000]]),
          ...saleLines('je-taxed', [['1510', 1000]], [['3001', 1000]]),
          ...saleLines('je-own-account', [['1510', 1000]], [['3045', 1000]]),
          ...saleLines(VOUCHER_ID, [['1510', 1000]], [['3004', 1000]]),
        ],
      }),
    )
    expect(ids(found)).toEqual([VOUCHER_ID, 'je-own-account'])
    expect(found.ok && found.candidates.map((candidate) => candidate.warnings.map((warning) => warning.code))).toEqual([[], ['LINK_REVENUE_ACCOUNT']])
  })

  it('offers a sale on another revenue account, and says which one a kreditfaktura reverses', async () => {
    const lines = saleLines(VOUCHER_ID, [['1510', 1250]], [['3041', 1000], ['2610', 250]])
    expect(await find(books({ lines }))).toMatchObject({
      candidates: [
        {
          journal_entry_id: VOUCHER_ID,
          warnings: [{ code: 'LINK_REVENUE_ACCOUNT', message_sv: expect.stringContaining('bokför försäljningen på 3041'), message_en: expect.any(String) }],
        },
      ],
    })
    expect(await link(books({ lines }))).toMatchObject({ ok: true })
  })

  it("says that the same accounts of the company's own share the sale differently, with the amounts", async () => {
    const items = [saleItem({ unit_price: 600, line_total: 600, vat_amount: 150, revenue_account: '3041' }), saleItem({ id: 'item-2', unit_price: 400, line_total: 400, vat_amount: 100, revenue_account: '3051' })]
    const lines = saleLines(VOUCHER_ID, [['1510', 1250]], [['3041', 400], ['3051', 600], ['2611', 250]])
    expect(await find(books({ invoices: [invoice({ items })], lines }))).toMatchObject({
      candidates: [{ warnings: [{ code: 'LINK_REVENUE_ACCOUNT', message_sv: expect.stringMatching(/på 3041 \(400\skr\), 3051 \(600\skr\), men fakturans rader står på 3041 \(600\skr\), 3051 \(400\skr\)/) }] }],
    })
  })

  it('takes an öre between the net and the moms for rounding, not for another account or project', async () => {
    const small = invoice({ total: 125, subtotal: 100, vat_amount: 25, items: [saleItem({ unit_price: 100, line_total: 100, vat_amount: 25 })] })
    const lines = saleLines(VOUCHER_ID, [['1510', 125]], [['3001', 100.01], ['2611', 24.99]])
    const found = await find(books({ invoices: [small], lines }))
    expect(found.ok && found.candidates.map((candidate) => candidate.warnings.map((warning) => warning.code))).toEqual([['LINK_VAT_AMOUNT']])
  })

  it("says that a sale on another project than the invoice's rows is reversed on the invoice's own", async () => {
    const onProject = { invoices: [invoice({ items: [saleItem({ dimensions: { '6': 'P1' } })] })] }
    expect(await find(books(onProject))).toMatchObject({
      candidates: [{ warnings: [{ code: 'LINK_DIMENSIONS', message_sv: expect.stringContaining('projekt eller kostnadsställe'), message_en: expect.any(String) }] }],
    })
    expect(await link(books(onProject))).toMatchObject({ ok: true })
    // An SIE file tags the revenue and leaves 1510 and the moms without.
    const lines = saleLines().map((line) => (line.account_number === '3001' ? { ...line, dimensions: { '6': 'P1' } } : line))
    expect(await find(books({ ...onProject, lines }))).toMatchObject({ candidates: [{ warnings: [] }] })
    expect(await find(books({ lines }))).toMatchObject({ candidates: [{ warnings: [{ code: 'LINK_DIMENSIONS' }] }] })
  })

  it('leaves out a verifikat of a locked year that a storno in a later period reverses', async () => {
    const storno = entry({ id: 'je-storno', source_type: 'storno', reverses_id: VOUCHER_ID, entry_date: '2027-01-02' })
    expect(ids(await find(books({ entries: [entry(), storno] })))).toEqual([])
  })

  describe('when a later verifikat has the same accounts and amounts the other way', () => {
    const creditLines = (entryId: string) => saleLines(entryId, [['3001', 1000], ['2611', 250]], [['1510', 1250]])

    it('says that the sale can have been taken out', async () => {
      const back = entry({ id: 'je-back', voucher_number: 8, entry_date: '2026-03-20', description: 'Korrigering av ver.nr. 7' })
      expect(await find(books({ entries: [entry(), back], lines: [...saleLines(), ...creditLines('je-back')] }))).toMatchObject({
        candidates: [
          {
            journal_entry_id: VOUCHER_ID,
            warnings: [{ code: 'LINK_TAKEN_BACK', message_sv: expect.stringContaining('B8 (2026-03-20, Korrigering av ver.nr. 7)'), message_en: expect.stringContaining('B8 (2026-03-20, Korrigering av ver.nr. 7)') }],
          },
        ],
      })
    })

    it('says nothing of a kreditfaktura registered here, which names its own invoice', async () => {
      const credit = entry({ id: 'je-credit', voucher_number: 8, entry_date: '2026-03-20', source_type: 'credit_note', source_id: 'inv-credit' })
      expect(await find(books({ entries: [entry(), credit], lines: [...saleLines(), ...creditLines('je-credit')] }))).toMatchObject({
        candidates: [{ journal_entry_id: VOUCHER_ID, warnings: [] }],
      })
    })

    it('still offers the sale that names the invoice first, among many of the same amount', async () => {
      const sales = Array.from({ length: 40 }, (_, index) => entry({ id: `je-${index}`, voucher_number: 1 + index, description: `Kundfaktura ${1042 + index}` }))
      const credit = entry({ id: 'je-credit', voucher_number: 900, description: 'Kreditfaktura 2001 avser faktura 1060' })
      const found = await find(books({ entries: [...sales.reverse(), credit], lines: [...sales.flatMap((sale) => saleLines(String(sale.id))), ...creditLines('je-credit')] }))
      expect(found).toMatchObject({ more: 0 })
      expect(ids(found)).toHaveLength(40)
      expect(found.ok && found.candidates[0]).toMatchObject({ label: 'B1', warnings: [{ code: 'LINK_TAKEN_BACK' }] })
    })

    it('does not put a sale of a later month before the one of the invoice\'s own', async () => {
      const month = (id: string, voucher_number: number, entry_date: string) => entry({ id, voucher_number, entry_date, description: 'Försäljning' })
      const entries = [month('je-may', 9, '2026-05-02'), month('je-april', 8, '2026-04-02'), month(VOUCHER_ID, 5, '2026-03-02')]
      const credit = entry({ id: 'je-credit', voucher_number: 6, entry_date: '2026-03-20', description: 'Kreditfaktura' })
      const found = await find(books({ entries: [...entries, credit], lines: [...entries.flatMap((sale) => saleLines(String(sale.id))), ...creditLines('je-credit')] }))
      expect(ids(found)).toEqual([VOUCHER_ID, 'je-april', 'je-may'])
    })
  })

  it('puts a verifikat that does not name the invoice, or is dated far off, after one that does', async () => {
    const found = await find(
      books({
        entries: [
          entry({ id: 'je-far', entry_date: '2026-08-01', description: 'Försäljning' }),
          entry({ id: 'je-unnamed', description: 'Försäljning' }),
          entry(),
        ],
        lines: [...saleLines('je-far'), ...saleLines('je-unnamed'), ...saleLines()],
      }),
    )
    expect(ids(found)).toEqual([VOUCHER_ID, 'je-unnamed', 'je-far'])
  })

  it('offers a hundred that are alike at most, in the order of their numbers, and counts the rest', async () => {
    const alike = Array.from({ length: 130 }, (_, index) => entry({ id: `je-${index}`, voucher_number: 1 + index, description: 'Försäljning' }))
    const found = await find(books({ entries: [...alike].reverse(), lines: alike.flatMap((sale) => saleLines(String(sale.id))) }))
    expect(found).toMatchObject({ ok: true, more: 30 })
    expect(found.ok && found.candidates.map(({ label }) => label)).toEqual(Array.from({ length: 100 }, (_, index) => `B${1 + index}`))
  })

  it('leaves out every reversed and taken verifikat among hundreds of the same amount, asked in slices a request can carry', async () => {
    const many = Array.from({ length: 250 }, (_, index) => entry({ id: `je-${index}`, voucher_number: 100 + index }))
    const state = books({
      invoices: [invoice(), ...many.slice(0, 125).map((e) => invoice({ id: `inv-${e.id}`, journal_entry_id: e.id }))],
      entries: [...many, ...many.slice(125, 249).map((e) => entry({ id: `storno-${e.id}`, source_type: 'storno', reverses_id: e.id, entry_date: '2027-01-02' }))],
      lines: many.flatMap((e) => saleLines(String(e.id))),
    })
    expect(ids(await find(state))).toEqual(['je-249'])
    const asked = [...state.findCalls('journal_entries', 'in'), ...state.findCalls('invoices', 'in')] as Array<[string, string[]]>
    expect(Math.max(...asked.map(([, list]) => list.length))).toBeLessThanOrEqual(100)
  })

  it('answers an empty list when no verifikat carries the amount', async () => {
    expect(await find(books({ entries: [] }))).toEqual({ ok: true, candidates: [], more: 0 })
  })
})
