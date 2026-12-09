import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReconciliationStatus } from '@/lib/reconciliation/bank-reconciliation'

const getScopedReconciliationStatus = vi.hoisted(() => vi.fn())
vi.mock('@/lib/reports/vat-close-check', () => ({ getScopedReconciliationStatus }))

const {
  assessForeignCashAccounts,
  cashAccountExclusionWarning,
  revalueCashAccounts,
  FX_FINANCIAL_GAIN_ACCOUNT,
  FX_FINANCIAL_LOSS_ACCOUNT,
} = await import('../cash-account-revaluation')
const { BookkeepingDatabaseError } = await import('../errors')

const COMPANY = 'company-1'
const BALANSDAG = '2026-12-31'

const eur = {
  cash_account_id: 'ca-eur',
  name: 'Bankkonto EUR',
  ledger_account: '1932',
  currency: 'EUR' as const,
}
const usd = {
  cash_account_id: 'ca-usd',
  name: 'Bankkonto USD',
  ledger_account: '1933',
  currency: 'USD' as const,
}

describe('revalueCashAccounts', () => {
  it('values a EUR account up: Dr 1932, Cr 8331, the 19xx line stamped EUR with 0 in it', () => {
    const result = revalueCashAccounts(
      [{ ...eur, balance_in_currency: 1000, balance_sek: 11000 }],
      new Map([['EUR', 11.5]]),
    )

    expect(result.lines).toEqual([
      {
        account_number: '1932',
        debit_amount: 500,
        credit_amount: 0,
        line_description: 'Omvärdering valutakonto EUR: orealiserad kursvinst',
        currency: 'EUR',
        amount_in_currency: 0,
      },
      {
        account_number: FX_FINANCIAL_GAIN_ACCOUNT,
        debit_amount: 0,
        credit_amount: 500,
        line_description: 'Orealiserade valutakursvinster, valutakonton',
      },
    ])
    expect(result.gain).toBe(500)
    expect(result.loss).toBe(0)
    expect(result.items).toEqual([
      {
        type: 'cash_account',
        source_id: 'ca-eur',
        reference: '1932 Bankkonto EUR',
        currency: 'EUR',
        amount_in_currency: 1000,
        original_rate: 11,
        closing_rate: 11.5,
        original_sek: 11000,
        closing_sek: 11500,
        difference_sek: 500,
      },
    ])
  })

  it('values a USD account down: Cr 1933, Dr 8336', () => {
    const result = revalueCashAccounts(
      [{ ...usd, balance_in_currency: 1000, balance_sek: 10800 }],
      new Map([['USD', 10.5]]),
    )

    expect(result.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1933', 0, 300],
      [FX_FINANCIAL_LOSS_ACCOUNT, 300, 0],
    ])
    expect(result.loss).toBe(300)
    expect(result.items[0]?.difference_sek).toBe(-300)
  })

  it('books a gain and a loss in one balanced set of lines, one 8331 and one 8336', () => {
    const result = revalueCashAccounts(
      [
        { ...eur, balance_in_currency: 16500, balance_sek: 180000 },
        { ...usd, balance_in_currency: 12400.5, balance_sek: 125000 },
      ],
      new Map([
        ['EUR', 11.2345],
        ['USD', 9.8765],
      ]),
    )

    const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
    const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
    expect(Math.round(debit * 100)).toBe(Math.round(credit * 100))
    expect(result.lines.filter((l) => l.account_number === FX_FINANCIAL_GAIN_ACCOUNT)).toHaveLength(1)
    expect(result.lines.filter((l) => l.account_number === FX_FINANCIAL_LOSS_ACCOUNT)).toHaveLength(1)
    // 16 500 EUR at 11,2345 = 185 369,25 less 180 000: a gain.
    expect(result.gain).toBe(5369.25)
    // 12 400,50 USD at 9,8765 = 122 473,54 less 125 000: a loss.
    expect(result.loss).toBe(2526.46)
  })

  it('leaves out an account already at the closing rate, and one whose currency has no rate', () => {
    const result = revalueCashAccounts(
      [
        { ...eur, balance_in_currency: 1000, balance_sek: 11500 },
        { ...usd, balance_in_currency: 1000, balance_sek: 10800 },
      ],
      new Map([['EUR', 11.5]]),
    )

    expect(result).toEqual({ items: [], lines: [], gain: 0, loss: 0 })
  })

  it('takes kronor left on an account holding nothing in its currency out to 8336', () => {
    const result = revalueCashAccounts(
      [{ ...eur, balance_in_currency: 0, balance_sek: 42.17 }],
      new Map([['EUR', 11.5]]),
    )

    expect(result.items[0]).toMatchObject({ original_rate: 0, closing_sek: 0, difference_sek: -42.17 })
    expect(result.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1932', 0, 42.17],
      [FX_FINANCIAL_LOSS_ACCOUNT, 42.17, 0],
    ])
  })

  it('values an overdrawn account: a negative balance at a higher rate is a loss', () => {
    const result = revalueCashAccounts(
      [{ ...eur, balance_in_currency: -100, balance_sek: -1100 }],
      new Map([['EUR', 11.5]]),
    )

    expect(result.items[0]?.difference_sek).toBe(-50)
    expect(result.lines[0]).toMatchObject({ account_number: '1932', credit_amount: 50 })
  })
})

/** A ledger: what account_currency_balance answers per account and currency. */
type Balances = Record<string, number | null>

function fakeSupabase(opts: {
  cashAccounts: Array<Record<string, unknown>>
  balances?: Balances
  cashAccountsError?: { message: string; code?: string }
  rpcError?: { message: string; code?: string }
}) {
  const rpc = vi.fn(async (_name: string, args: Record<string, unknown>) => {
    if (opts.rpcError) return { data: null, error: opts.rpcError }
    const key = `${args.p_account_number}|${args.p_currency}`
    const balances = opts.balances ?? {}
    return { data: key in balances ? balances[key] : 0, error: null }
  })
  const chain: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'neq', 'order']) chain[method] = vi.fn(() => chain)
  chain.then = (resolve: (v: unknown) => void) =>
    resolve(opts.cashAccountsError ? { data: null, error: opts.cashAccountsError } : { data: opts.cashAccounts, error: null })
  return { from: vi.fn(() => chain), rpc }
}

function status(overrides: Partial<ReconciliationStatus> = {}): ReconciliationStatus {
  return { is_reconciled: true, opening_difference: null, ...overrides } as ReconciliationStatus
}

describe('assessForeignCashAccounts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getScopedReconciliationStatus.mockResolvedValue({ status: status() })
  })

  const rows = [
    { id: 'ca-eur', name: 'Bankkonto EUR', ledger_account: '1932', currency: 'EUR' },
    { id: 'ca-usd', name: 'Bankkonto USD', ledger_account: '1933', currency: 'USD' },
  ]

  it('values an avstämt account at what the ledger holds in the currency and in kronor', async () => {
    const supabase = fakeSupabase({
      cashAccounts: [rows[0]],
      balances: { '1932|EUR': 1000, '1932|SEK': 11000 },
    })

    const result = await assessForeignCashAccounts(supabase as never, COMPANY, BALANSDAG)

    expect(result).toEqual({
      revaluable: [{ ...eur, balance_in_currency: 1000, balance_sek: 11000 }],
      excluded: [],
    })
    expect(supabase.rpc).toHaveBeenCalledWith('account_currency_balance', {
      p_company_id: COMPANY,
      p_account_number: '1932',
      p_currency: 'EUR',
      p_through: BALANSDAG,
    })
    // From the latest IB through balansdagen, scoped to the account itself.
    expect(getScopedReconciliationStatus).toHaveBeenCalledWith(supabase, COMPANY, undefined, BALANSDAG, '1932')
  })

  it('leaves out an account that is not avstämt: its difference is missing bookkeeping', async () => {
    getScopedReconciliationStatus.mockResolvedValue({ status: status({ is_reconciled: false }) })
    const supabase = fakeSupabase({
      cashAccounts: [rows[1]],
      balances: { '1933|USD': 900, '1933|SEK': 48250 },
    })

    const result = await assessForeignCashAccounts(supabase as never, COMPANY, BALANSDAG)

    expect(result.revaluable).toEqual([])
    expect(result.excluded).toEqual([{ ...usd, reason: 'not_reconciled', balance_sek: 48250 }])
  })

  it('leaves out an account whose books end elsewhere than the bank starts', async () => {
    getScopedReconciliationStatus.mockResolvedValue({ status: status({ opening_difference: 250 }) })
    const supabase = fakeSupabase({
      cashAccounts: [rows[0]],
      balances: { '1932|EUR': 1000, '1932|SEK': 11000 },
    })

    const result = await assessForeignCashAccounts(supabase as never, COMPANY, BALANSDAG)

    expect(result.excluded.map((a) => a.reason)).toEqual(['not_reconciled'])
  })

  it('leaves out an account whose balance in the currency cannot be read, without asking the reconciliation', async () => {
    const supabase = fakeSupabase({
      cashAccounts: [rows[0]],
      balances: { '1932|EUR': null, '1932|SEK': 5000 },
    })

    const result = await assessForeignCashAccounts(supabase as never, COMPANY, BALANSDAG)

    expect(result.excluded).toEqual([{ ...eur, reason: 'currency_balance_unknown', balance_sek: 5000 }])
    expect(getScopedReconciliationStatus).not.toHaveBeenCalled()
  })

  it('names nothing for an account with nothing on it in kronor', async () => {
    const supabase = fakeSupabase({
      cashAccounts: rows,
      balances: { '1932|EUR': 0, '1932|SEK': 0, '1933|USD': null, '1933|SEK': 0 },
    })

    const result = await assessForeignCashAccounts(supabase as never, COMPANY, BALANSDAG)

    expect(result).toEqual({ revaluable: [], excluded: [] })
  })

  it('reads only accounts kept in a foreign currency', async () => {
    const supabase = fakeSupabase({
      cashAccounts: [
        { id: 'ca-sek', name: 'Företagskonto', ledger_account: '1930', currency: 'sek' },
        { id: 'ca-none', name: 'Kassa', ledger_account: '1910', currency: null },
        { id: 'ca-noledger', name: 'Utan konto', ledger_account: null, currency: 'EUR' },
      ],
    })

    const result = await assessForeignCashAccounts(supabase as never, COMPANY, BALANSDAG)

    expect(result).toEqual({ revaluable: [], excluded: [] })
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('throws when the ledger cannot be read, never reading a failure as no balance', async () => {
    const supabase = fakeSupabase({ cashAccounts: [rows[0]], rpcError: { message: 'boom', code: '57014' } })

    await expect(assessForeignCashAccounts(supabase as never, COMPANY, BALANSDAG)).rejects.toBeInstanceOf(
      BookkeepingDatabaseError,
    )
  })

  it('throws when the cash accounts cannot be read', async () => {
    const supabase = fakeSupabase({ cashAccounts: [], cashAccountsError: { message: 'denied' } })

    await expect(assessForeignCashAccounts(supabase as never, COMPANY, BALANSDAG)).rejects.toBeInstanceOf(
      BookkeepingDatabaseError,
    )
  })
})

describe('cashAccountExclusionWarning', () => {
  it('names the account, the balansdag and the remedy for each reason', () => {
    const notReconciled = cashAccountExclusionWarning({ ...usd, reason: 'not_reconciled', balance_sek: 1 }, BALANSDAG)
    expect(notReconciled).toContain('1933 Bankkonto USD (USD)')
    expect(notReconciled).toContain('inte avstämt')
    expect(notReconciled).toContain(BALANSDAG)
    expect(notReconciled).toContain('ÅRL 4 kap. 13 §')

    const unknown = cashAccountExclusionWarning({ ...eur, reason: 'currency_balance_unknown', balance_sek: 1 }, BALANSDAG)
    expect(unknown).toContain('1932 Bankkonto EUR (EUR)')
    expect(unknown).toContain('utan belopp i EUR')
  })
})
