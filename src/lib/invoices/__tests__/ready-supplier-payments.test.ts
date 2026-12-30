/**
 * matchReadySupplierPayments (../ready-supplier-payments.ts): Att bokföra's
 * ready-made supplier payments for an agent. The selection is the app's own
 * (selectReadyMatches, applyReadyMatchChecks) on reads made on the server, and
 * each pair books through bookSupplierBankMatch, the row's own match door.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'

vi.mock('@/lib/invoices/book-supplier-bank-match', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/book-supplier-bank-match')>()),
  bookSupplierBankMatch: vi.fn(),
}))
vi.mock('@/lib/payments/orders/signed-payment', () => ({ checkBankHeldPayments: vi.fn() }))
vi.mock('@/lib/supplier-invoices/book-service', () => ({ bookSupplierInvoice: vi.fn() }))

import { bookSupplierBankMatch } from '@/lib/invoices/book-supplier-bank-match'
import { checkBankHeldPayments } from '@/lib/payments/orders/signed-payment'
import { priceOperation } from '@/lib/pending-operations/unattended-limit'
import { bookSupplierInvoice } from '@/lib/supplier-invoices/book-service'
import { supplierInvoicesMatchReadyPayments } from '@/lib/operations/supplier-ready-payments'
import { DUPLICATE_CHECK_FAILED_WARNING } from '@/lib/transactions/duplicate-check-warning'
import { READY_SUPPLIER_PAYMENTS_MAX, matchReadySupplierPayments } from '../ready-supplier-payments'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const TX = { exact: uuid(1), short: uuid(2), twinA: uuid(3), twinB: uuid(4), stale: uuid(5), held: uuid(6), customer: uuid(7) }
const SI = { exact: uuid(101), short: uuid(102), twin: uuid(103), paid: uuid(105), held: uuid(106), other: uuid(107) }
const CUSTOMER_INVOICE = uuid(201)

interface Row {
  id: string
  date: string
  description: string
  merchant_name: string | null
  amount: number
  currency: string
  cash_account_id: string | null
  document_id: string | null
  journal_entry_id: string | null
  is_ignored: boolean
  invoice_id: string | null
  supplier_invoice_id: string | null
  potential_invoice_id: string | null
  potential_supplier_invoice_id: string | null
  potential_journal_entry_id: string | null
  potential_match_confidence: number | null
}

const bankRow = (id: string, date: string, amount: number, supplierInvoiceId: string, extra: Partial<Row> = {}): Row => ({
  id,
  date,
  description: `Betalning ${id.slice(-3)}`,
  merchant_name: null,
  amount,
  currency: 'SEK',
  cash_account_id: null,
  document_id: null,
  journal_entry_id: null,
  is_ignored: false,
  invoice_id: null,
  supplier_invoice_id: null,
  potential_invoice_id: null,
  potential_supplier_invoice_id: supplierInvoiceId,
  potential_journal_entry_id: null,
  potential_match_confidence: null,
  ...extra,
})

const owed = (id: string, remaining: number, name = 'Leverantör AB', number = `F-${id.slice(-3)}`) => ({
  id,
  number,
  date: '2026-10-20',
  remaining_amount: remaining,
  currency: 'SEK',
  party: { name },
})

type Call = { method: string; args: unknown[] }
const idsOf = (calls: Call[]) => (calls.find((c) => c.method === 'in' && c.args[0] === 'id')?.args[1] ?? []) as string[]
const eqOf = (calls: Call[], column: string) => calls.find((c) => c.method === 'eq' && c.args[0] === column)?.args[1]

function setup({
  rows = [
    bankRow(TX.short, '2026-11-02', -900, SI.short),
    bankRow(TX.exact, '2026-11-03', -1250, SI.exact),
    bankRow(TX.twinA, '2026-11-04', -400, SI.twin),
    bankRow(TX.twinB, '2026-11-05', -400, SI.twin),
    bankRow(TX.stale, '2026-11-06', -300, SI.paid),
    bankRow(TX.held, '2026-11-07', -700, SI.held),
  ],
  supplierInvoices = [owed(SI.exact, 1250), owed(SI.short, 1000), owed(SI.twin, 400), owed(SI.held, 700)],
  customerInvoices = [] as ReturnType<typeof owed>[],
}: { rows?: Row[]; supplierInvoices?: ReturnType<typeof owed>[]; customerInvoices?: ReturnType<typeof owed>[] } = {}) {
  const mock = createTableMockSupabase()
  mock.setTable('open_bank_rows', (calls) => {
    const range = calls.find((c) => c.method === 'range')?.args as [number, number] | undefined
    return { data: range && range[0] > 0 ? [] : rows }
  })
  mock.setTable('supplier_invoices', (calls) => {
    // The booking's own read of one invoice, with its supplier and items.
    const one = eqOf(calls, 'id')
    if (one) return { data: { id: one, status: 'approved', items: [], supplier: { name: 'Leverantör AB' } } }
    const ids = idsOf(calls)
    return { data: supplierInvoices.filter((i) => ids.includes(i.id)) }
  })
  mock.setTable('invoices', (calls) => ({ data: customerInvoices.filter((i) => idsOf(calls).includes(i.id)) }))
  mock.setTable('transactions', (calls) => {
    const id = eqOf(calls, 'id') as string
    const row = rows.find((r) => r.id === id)
    return { data: row ? { ...row, amount_sek: row.amount } : null }
  })
  const ctx = { supabase: mock.supabase as never, companyId: COMPANY_ID, userId: USER_ID, log: createLogger('test') }
  return { ...mock, ctx }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(checkBankHeldPayments).mockImplementation(async (_s, _c, ids) => ({
    payments: (ids as string[]).includes(SI.held) ? [{ supplier_invoice_id: SI.held } as never] : [],
    warnings: [],
    failed: false,
  }))
  let n = 0
  vi.mocked(bookSupplierBankMatch).mockImplementation(async () => ({ ok: true, journalEntryId: uuid(900 + ++n), warnings: [] }) as never)
})

describe('matchReadySupplierPayments: the registrations the approval books first', () => {
  const rows = [bankRow(TX.exact, '2026-11-03', -80000, SI.exact), bankRow(TX.short, '2026-11-04', -500, SI.short)]
  const supplierInvoices = [owed(SI.exact, 80000), owed(SI.short, 500)]
  const dryRun = async (settings: Record<string, unknown> | null, error?: unknown) => {
    const { ctx, setTable } = setup({ rows, supplierInvoices })
    setTable('company_settings', { data: settings, error: error ?? null } as never)
    const outcome = await matchReadySupplierPayments(ctx, {}, { dryRun: true })
    if (!outcome.ok || !outcome.dryRun) throw new Error('expected a dry run')
    const preview = outcome.preview as { payments: Array<Record<string, unknown>> }
    return {
      totals: preview.payments.map((p) => ('registration_total_sek' in p ? p.registration_total_sek : 'none')),
      price: priceOperation('match_ready_supplier_payments', preview),
    }
  }
  const deferring = { accounting_method: 'accrual', defer_invoice_booking: true }

  it('states what each registration debits, moms under omvänd betalningsskyldighet included, and prices it', async () => {
    vi.mocked(bookSupplierInvoice).mockImplementation(async (_ctx, id) =>
      (id === SI.exact
        ? { ok: true, dryRun: true, preview: { journal_entry: { lines: [], total_debit: 100000 } } }
        : { ok: false, code: 'SI_BOOK_ALREADY_BOOKED' }) as never)
    expect(await dryRun(deferring)).toEqual({ totals: [100000, 'none'], price: 100500 })
    expect(vi.mocked(bookSupplierInvoice).mock.calls.every(([, , options]) => options?.dryRun === true)).toBe(true)
  })

  it('leaves the price unknown when a registration cannot be worked out', async () => {
    // The pair that is refused is named, so it can be left out.
    vi.mocked(bookSupplierInvoice).mockResolvedValue({ ok: false, code: 'SI_BOOK_PERIOD_LOCKED' } as never)
    expect(await dryRun(deferring)).toEqual({ totals: [null, 'none'], price: Number.POSITIVE_INFINITY })
    expect(await dryRun(null, { message: 'timeout' })).toEqual({ totals: [null, null], price: Number.POSITIVE_INFINITY })
  })

  it('says nothing of registrations for a company that books at registration', async () => {
    expect(await dryRun({ accounting_method: 'accrual', defer_invoice_booking: false })).toEqual({ totals: ['none', 'none'], price: 80500 })
    expect(bookSupplierInvoice).not.toHaveBeenCalled()
  })
})

describe('matchReadySupplierPayments: dry run', () => {
  it('names the exact payments as Att bokföra selects them, and every other row with its reason', async () => {
    const { ctx, findCall } = setup()

    const outcome = await matchReadySupplierPayments(ctx, {}, { dryRun: true })

    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (!outcome.ok || !outcome.dryRun) return
    expect(outcome.preview).toMatchObject({ match_count: 1, skip_count: 5 })
    const payments = outcome.preview.payments as Array<Record<string, unknown>>
    expect(payments[0]).toMatchObject({
      transaction_id: TX.exact,
      amount: -1250,
      supplier_invoice_id: SI.exact,
      supplier_name: 'Leverantör AB',
      supplier_invoice_number: `F-${SI.exact.slice(-3)}`,
      outcome: 'match',
      code: null,
    })
    expect(Object.fromEntries(payments.slice(1).map((p) => [p.transaction_id, [p.outcome, p.code]]))).toEqual({
      [TX.short]: ['left_out', 'amount_differs'],
      [TX.twinA]: ['left_out', 'shared'],
      [TX.twinB]: ['left_out', 'shared'],
      [TX.stale]: ['left_out', 'stale'],
      [TX.held]: ['left_out', 'held_payment'],
    })
    expect(bookSupplierBankMatch).not.toHaveBeenCalled()
    // The company's rows only, and every page of them.
    expect(findCall('open_bank_rows', 'eq')).toEqual(['company_id', COMPANY_ID])
    expect(findCall('supplier_invoices', 'eq')).toEqual(['company_id', COMPANY_ID])
    // The bank was asked about the ready invoices, as the row's own dialog asks.
    const [, , asked, via] = vi.mocked(checkBankHeldPayments).mock.calls[0]
    expect([...asked].sort()).toEqual([SI.exact, SI.held])
    expect(via).toBe('bank_row')
  })

  it('leaves out a row whose customer invoice suggestion comes first, as on the row', async () => {
    const { ctx } = setup({
      rows: [bankRow(TX.customer, '2026-11-03', -500, SI.other, { potential_invoice_id: CUSTOMER_INVOICE })],
      supplierInvoices: [owed(SI.other, 500)],
      customerInvoices: [owed(CUSTOMER_INVOICE, 500, 'Kund AB')],
    })

    const outcome = await matchReadySupplierPayments(ctx, {}, { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'SUPPLIER_READY_PAYMENTS_NONE' })
  })

  it('books nothing past a payment the bank may still make when the payment orders cannot be read', async () => {
    vi.mocked(checkBankHeldPayments).mockResolvedValue({ payments: [], warnings: [], failed: true, error: new Error('down') })
    const { ctx } = setup()

    const outcome = await matchReadySupplierPayments(ctx, {}, { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'SUPPLIER_READY_PAYMENTS_NONE' })
    if (outcome.ok) return
    const exact = (outcome.details?.payments as Array<Record<string, unknown>>).find((p) => p.transaction_id === TX.exact)
    expect(exact).toMatchObject({ outcome: 'left_out', code: 'unchecked' })
  })

  it('takes only the named rows, and says why a named row has nothing ready', async () => {
    const { ctx } = setup()
    const unknown = uuid(999)

    const outcome = await matchReadySupplierPayments(ctx, { transaction_ids: [TX.exact, unknown] }, { dryRun: true })

    if (!outcome.ok || !outcome.dryRun) throw new Error('expected a preview')
    expect((outcome.preview.payments as Array<Record<string, unknown>>).map((p) => [p.transaction_id, p.outcome, p.code])).toEqual([
      [TX.exact, 'match', null],
      [unknown, 'left_out', 'not_ready'],
    ])
  })

  it(`stages at most ${READY_SUPPLIER_PAYMENTS_MAX} pairs, oldest first, and answers the rest over_limit`, async () => {
    const count = READY_SUPPLIER_PAYMENTS_MAX + 2
    const rows = Array.from({ length: count }, (_, i) => bankRow(uuid(1000 + i), `2026-11-${String(1 + (i % 28)).padStart(2, '0')}`, -(100 + i), uuid(2000 + i)))
    const { ctx } = setup({ rows, supplierInvoices: rows.map((r, i) => owed(uuid(2000 + i), 100 + i)) })

    const outcome = await matchReadySupplierPayments(ctx, {}, { dryRun: true })

    if (!outcome.ok || !outcome.dryRun) throw new Error('expected a preview')
    const payments = outcome.preview.payments as Array<{ date: string; outcome: string; code: string | null }>
    expect(outcome.preview.match_count).toBe(READY_SUPPLIER_PAYMENTS_MAX)
    expect(payments.filter((p) => p.code === 'over_limit')).toHaveLength(2)
    const booked = payments.filter((p) => p.outcome === 'match').map((p) => p.date)
    expect(booked).toEqual([...booked].sort())
    // The two left over are the newest rows: the next call takes them.
    const over = payments.filter((p) => p.code === 'over_limit').map((p) => p.date)
    expect(over.every((d) => d >= booked[booked.length - 1])).toBe(true)
  })
})

describe('matchReadySupplierPayments: approval', () => {
  it('books each pinned pair through the row\'s own match door, as a person confirming the suggestion', async () => {
    const { ctx } = setup()

    const outcome = await matchReadySupplierPayments(
      ctx,
      { matches: [{ transaction_id: TX.exact, supplier_invoice_id: SI.exact }] },
      { dryRun: false },
    )

    expect(outcome).toMatchObject({ ok: true, data: { matched_count: 1, skipped_count: 0 } })
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.payments).toEqual([
      expect.objectContaining({ transaction_id: TX.exact, outcome: 'matched', journal_entry_id: uuid(901) }),
    ])
    expect(bookSupplierBankMatch).toHaveBeenCalledTimes(1)
    const [, args] = vi.mocked(bookSupplierBankMatch).mock.calls[0]
    expect(args).toMatchObject({
      transaction: { id: TX.exact, amount: -1250 },
      invoice: { id: SI.exact },
      userId: USER_ID,
      companyId: COMPANY_ID,
      match: { action: 'matched', method: 'manual_confirm', confidence: 1 },
      linkBasis: { basis: 'user_confirmed' },
    })
    // Nothing the door would ask a person about is passed on their behalf.
    expect(args).not.toHaveProperty('force')
    expect(args).not.toHaveProperty('stornoExisting')
    expect(args).not.toHaveProperty('customLines')
  })

  it('selects again at approval: a pair whose row now points elsewhere or no longer pays exactly is left out', async () => {
    const { ctx } = setup({
      rows: [bankRow(TX.exact, '2026-11-03', -1250, SI.other), bankRow(TX.short, '2026-11-02', -900, SI.short)],
      supplierInvoices: [owed(SI.other, 1250), owed(SI.short, 1000)],
    })

    const outcome = await matchReadySupplierPayments(
      ctx,
      {
        matches: [
          { transaction_id: TX.exact, supplier_invoice_id: SI.exact },
          { transaction_id: TX.short, supplier_invoice_id: SI.short },
        ],
      },
      { dryRun: false },
    )

    expect(outcome).toMatchObject({ ok: false, code: 'SUPPLIER_READY_PAYMENTS_NONE' })
    if (outcome.ok) return
    expect((outcome.details?.payments as Array<Record<string, unknown>>).map((p) => [p.transaction_id, p.code])).toEqual([
      [TX.exact, 'changed'],
      [TX.short, 'amount_differs'],
    ])
    expect(bookSupplierBankMatch).not.toHaveBeenCalled()
  })

  it('answers a refused pair on its row and books the others', async () => {
    const rows = [bankRow(TX.exact, '2026-11-03', -1250, SI.exact), bankRow(TX.twinA, '2026-11-04', -400, SI.twin)]
    const { ctx } = setup({ rows, supplierInvoices: [owed(SI.exact, 1250), owed(SI.twin, 400)] })
    vi.mocked(bookSupplierBankMatch)
      .mockResolvedValueOnce({ ok: false, code: 'MATCH_SI_POSSIBLE_DUPLICATE' } as never)
      .mockResolvedValueOnce({ ok: true, journalEntryId: uuid(950), warnings: [DUPLICATE_CHECK_FAILED_WARNING] } as never)

    const outcome = await matchReadySupplierPayments(
      ctx,
      {
        matches: [
          { transaction_id: TX.exact, supplier_invoice_id: SI.exact },
          { transaction_id: TX.twinA, supplier_invoice_id: SI.twin },
        ],
      },
      { dryRun: false },
    )

    // What a booked pair left to look at reaches the approver.
    expect(outcome).toMatchObject({ ok: true, data: { matched_count: 1, skipped_count: 1 }, warnings: [DUPLICATE_CHECK_FAILED_WARNING] })
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.payments.map((p) => [p.transaction_id, p.outcome, p.code])).toEqual([
      [TX.exact, 'refused', 'MATCH_SI_POSSIBLE_DUPLICATE'],
      [TX.twinA, 'matched', null],
    ])
  })

  it('answers a booking that throws as failed, and goes on', async () => {
    const rows = [bankRow(TX.exact, '2026-11-03', -1250, SI.exact), bankRow(TX.twinA, '2026-11-04', -400, SI.twin)]
    const { ctx } = setup({ rows, supplierInvoices: [owed(SI.exact, 1250), owed(SI.twin, 400)] })
    vi.mocked(bookSupplierBankMatch)
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce({ ok: true, journalEntryId: uuid(951), warnings: [] } as never)

    const outcome = await matchReadySupplierPayments(
      ctx,
      {
        matches: [
          { transaction_id: TX.exact, supplier_invoice_id: SI.exact },
          { transaction_id: TX.twinA, supplier_invoice_id: SI.twin },
        ],
      },
      { dryRun: false },
    )

    if (!outcome.ok || outcome.dryRun) throw new Error('expected a booking')
    expect(outcome.data.payments.map((p) => [p.transaction_id, p.outcome])).toEqual([
      [TX.exact, 'failed'],
      [TX.twinA, 'matched'],
    ])
  })
})

describe('many rows left out', () => {
  it('lists the pairs and the first 100 rows left out, and counts them all', async () => {
    const stale = Array.from({ length: 120 }, (_, i) => bankRow(uuid(2000 + i), '2026-10-01', -10, uuid(3000 + i)))
    const { ctx } = setup({ rows: [...stale, bankRow(TX.exact, '2026-11-03', -1250, SI.exact)], supplierInvoices: [owed(SI.exact, 1250)] })

    const outcome = await matchReadySupplierPayments(ctx, {}, { dryRun: true })

    if (!outcome.ok || !outcome.dryRun) throw new Error('expected a preview')
    const payments = outcome.preview.payments as Array<{ transaction_id: string; outcome: string }>
    expect(outcome.preview).toMatchObject({ match_count: 1, skip_count: 120 })
    expect(payments).toHaveLength(101)
    expect(payments[0]).toMatchObject({ transaction_id: TX.exact, outcome: 'match' })
  })
})

describe('an approval that books no pair', () => {
  const pinned = { matches: [{ transaction_id: TX.exact, supplier_invoice_id: SI.exact }] }

  it("answers as its refused pair did, with each row's answer", async () => {
    const { ctx } = setup({ rows: [bankRow(TX.exact, '2026-11-03', -1250, SI.exact)], supplierInvoices: [owed(SI.exact, 1250)] })
    vi.mocked(bookSupplierBankMatch).mockResolvedValueOnce({ ok: false, code: 'MATCH_SI_POSSIBLE_DUPLICATE' } as never)

    const outcome = await matchReadySupplierPayments(ctx, pinned, { dryRun: false })

    expect(outcome).toMatchObject({ ok: false, code: 'MATCH_SI_POSSIBLE_DUPLICATE' })
    if (outcome.ok) return
    expect((outcome.details?.payments as Array<Record<string, unknown>>).map((p) => [p.transaction_id, p.outcome])).toEqual([
      [TX.exact, 'refused'],
    ])
  })

  it('hands over the error of a pair that failed, so the approval path can give the proposal back', async () => {
    const { ctx } = setup({ rows: [bankRow(TX.exact, '2026-11-03', -1250, SI.exact)], supplierInvoices: [owed(SI.exact, 1250)] })
    const review = new Error('a booking review rule matches')
    vi.mocked(bookSupplierBankMatch).mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR', error: review } as never)

    const outcome = await matchReadySupplierPayments(ctx, pinned, { dryRun: false })

    expect(outcome).toEqual({ ok: false, code: 'INTERNAL_ERROR', error: review })
  })

  it('hands on the error of a later pair over the refusal of an earlier one', async () => {
    const rows = [bankRow(TX.exact, '2026-11-03', -1250, SI.exact), bankRow(TX.twinA, '2026-11-04', -400, SI.twin)]
    const { ctx } = setup({ rows, supplierInvoices: [owed(SI.exact, 1250), owed(SI.twin, 400)] })
    const missing = new Error('accounts missing from the chart')
    vi.mocked(bookSupplierBankMatch)
      .mockResolvedValueOnce({ ok: false, code: 'MATCH_SI_POSSIBLE_DUPLICATE' } as never)
      .mockResolvedValueOnce({ ok: false, code: 'ACCOUNTS_NOT_IN_CHART', error: missing } as never)

    const outcome = await matchReadySupplierPayments(
      ctx,
      { matches: [...pinned.matches, { transaction_id: TX.twinA, supplier_invoice_id: SI.twin }] },
      { dryRun: false },
    )

    expect(outcome).toEqual({ ok: false, code: 'ACCOUNTS_NOT_IN_CHART', error: missing })
  })

  it('gives the proposal back when a write did not answer, with each row\'s answer', async () => {
    const { ctx } = setup({ rows: [bankRow(TX.exact, '2026-11-03', -1250, SI.exact)], supplierInvoices: [owed(SI.exact, 1250)] })
    // The door undoes its own writes and answers with a 5xx code, no error.
    vi.mocked(bookSupplierBankMatch).mockResolvedValueOnce({ ok: false, code: 'MATCH_SI_LINK_TX_FAILED' } as never)

    const outcome = await matchReadySupplierPayments(ctx, pinned, { dryRun: false })

    expect(outcome).toMatchObject({ ok: false, code: 'MATCH_SI_LINK_TX_FAILED', returnToPending: true })
    if (outcome.ok) return
    expect((outcome.details?.payments as Array<Record<string, unknown>>).map((p) => [p.transaction_id, p.outcome])).toEqual([
      [TX.exact, 'failed'],
    ])
  })

  it('gives the proposal back when the bank rows cannot be read at approval', async () => {
    const { ctx, setTable } = setup()
    setTable('open_bank_rows', () => ({ data: null, error: { message: 'timeout' } }))

    const outcome = await matchReadySupplierPayments(ctx, pinned, { dryRun: false })

    expect(outcome).toEqual({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    expect(bookSupplierBankMatch).not.toHaveBeenCalled()
  })

  it('gives the proposal back when the payment orders cannot be read at approval, and books nothing', async () => {
    const { ctx } = setup()
    vi.mocked(checkBankHeldPayments).mockResolvedValue({ payments: [], warnings: [], failed: true, error: new Error('down') })

    const outcome = await matchReadySupplierPayments(ctx, pinned, { dryRun: false })

    expect(outcome).toEqual({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    expect(bookSupplierBankMatch).not.toHaveBeenCalled()
  })

  it('answers a pair whose booking failed with an error as failed when another books', async () => {
    const rows = [bankRow(TX.exact, '2026-11-03', -1250, SI.exact), bankRow(TX.twinA, '2026-11-04', -400, SI.twin)]
    const { ctx } = setup({ rows, supplierInvoices: [owed(SI.exact, 1250), owed(SI.twin, 400)] })
    vi.mocked(bookSupplierBankMatch)
      .mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR', error: new Error('write failed') } as never)
      .mockResolvedValueOnce({ ok: true, journalEntryId: uuid(952), warnings: [] } as never)

    const outcome = await matchReadySupplierPayments(
      ctx,
      { matches: [...pinned.matches, { transaction_id: TX.twinA, supplier_invoice_id: SI.twin }] },
      { dryRun: false },
    )

    if (!outcome.ok || outcome.dryRun) throw new Error('expected a booking')
    expect(outcome.data.payments.map((p) => [p.transaction_id, p.outcome, p.code])).toEqual([
      [TX.exact, 'failed', 'INTERNAL_ERROR'],
      [TX.twinA, 'matched', null],
    ])
  })

  it('answers a write the door undid as failed, not refused, when another books', async () => {
    const rows = [bankRow(TX.exact, '2026-11-03', -1250, SI.exact), bankRow(TX.twinA, '2026-11-04', -400, SI.twin)]
    const { ctx } = setup({ rows, supplierInvoices: [owed(SI.exact, 1250), owed(SI.twin, 400)] })
    vi.mocked(bookSupplierBankMatch)
      .mockResolvedValueOnce({ ok: false, code: 'MATCH_SI_RECORD_PAYMENT_FAILED' } as never)
      .mockResolvedValueOnce({ ok: true, journalEntryId: uuid(953), warnings: [] } as never)

    const outcome = await matchReadySupplierPayments(
      ctx,
      { matches: [...pinned.matches, { transaction_id: TX.twinA, supplier_invoice_id: SI.twin }] },
      { dryRun: false },
    )

    if (!outcome.ok || outcome.dryRun) throw new Error('expected a booking')
    expect(outcome.data.payments.map((p) => [p.transaction_id, p.outcome, p.code])).toEqual([
      [TX.exact, 'failed', 'MATCH_SI_RECORD_PAYMENT_FAILED'],
      [TX.twinA, 'matched', null],
    ])
  })
})

describe('gnubok_match_ready_supplier_payments staging', () => {
  it('pins exactly the pairs the preview names, and titles the proposal by their count', () => {
    const stage = supplierInvoicesMatchReadyPayments.mcp!.stage!
    const preview = {
      match_count: 2,
      payments: [
        { transaction_id: TX.exact, supplier_invoice_id: SI.exact, outcome: 'match' },
        { transaction_id: TX.twinA, supplier_invoice_id: SI.twin, outcome: 'match' },
        { transaction_id: TX.short, supplier_invoice_id: SI.short, outcome: 'left_out' },
      ],
    }
    const params = stage.pinParams!({}, preview)
    expect(params).toEqual({
      matches: [
        { transaction_id: TX.exact, supplier_invoice_id: SI.exact },
        { transaction_id: TX.twinA, supplier_invoice_id: SI.twin },
      ],
    })
    // The pinned params are a valid input of their own, as the approval re-validates them.
    expect(supplierInvoicesMatchReadyPayments.input.safeParse(params).success).toBe(true)
    expect(String(stage.title({}, preview))).toContain('Matcha 2 leverantörsbetalningar')
  })
})
