import { beforeEach, describe, expect, it, vi } from 'vitest'

const trialBalanceMock = vi.fn()
vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: (...args: unknown[]) => trialBalanceMock(...args),
}))

import {
  bankBalanceDay,
  checkBankBalance,
  dayEndBalance,
  isKeptInForeignCurrency,
  type BankBalanceCheckAccount,
} from '../bank-balance-check'

const COMPANY = 'company-1'
const PERIODS = [
  { id: 'fy-2025', period_start: '2025-01-01', period_end: '2025-12-31' },
  { id: 'fy-2026', period_start: '2026-01-01', period_end: '2026-12-31' },
]

interface Facts {
  history_start: string | null
  rows_count?: number
  rows_total: number
  unbooked_count: number
  unbooked_total: number
  ignored_count: number
  ignored_total: number
}

interface BankRow {
  date: string
  amount: number
  balance_after: number | null
}

/**
 * A client whose reads answer by table: the company's ledger currency, its
 * fiscal periods, the bank rows and get_bank_balance_facts. Records the RPC
 * arguments and how many bank-row reads were made.
 */
function client(
  options: {
    ledgerCurrency?: string | null
    companyError?: string
    periods?: typeof PERIODS
    facts?: Facts
    factsError?: string
    rows?: BankRow[]
  } = {},
) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = []
  const rowReads = { count: 0 }
  const answer = (data: unknown, error: unknown = null) => Promise.resolve({ data, error })
  const rows = options.rows ?? []
  const supabase = {
    from(table: string) {
      if (table === 'transactions') rowReads.count++
      // The bank-row reads filter on date: through (lte), before (lt), after (gt), from (gte) or on (eq).
      const filter: { lte?: string; lt?: string; gt?: string; gte?: string; on?: string } = {}
      const chain = {
        select: () => chain,
        eq: (column: string, value: string) => {
          if (column === 'date') filter.on = value
          return chain
        },
        or: () => chain,
        order: () => chain,
        limit: () => chain,
        range: () => chain,
        gte: (_column: string, value: string) => {
          filter.gte = value
          return chain
        },
        lte: (_column: string, value: string) => {
          filter.lte = value
          return chain
        },
        lt: (_column: string, value: string) => {
          filter.lt = value
          return chain
        },
        gt: (_column: string, value: string) => {
          filter.gt = value
          return chain
        },
        maybeSingle: () => {
          if (table === 'companies') {
            if (options.companyError) return answer(null, { message: options.companyError })
            return answer({ ledger_currency: options.ledgerCurrency === undefined ? 'SEK' : options.ledgerCurrency })
          }
          if (table === 'transactions') {
            const dates = rows
              .map((r) => r.date)
              .filter(
                (d) =>
                  (filter.lte ? d <= filter.lte : true) && (filter.lt ? d < filter.lt : true) && (filter.gt ? d > filter.gt : true),
              )
              .sort()
            const date = filter.lte || filter.lt ? dates[dates.length - 1] : dates[0]
            return answer(date ? { date } : null)
          }
          return answer(null)
        },
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          const data =
            table === 'fiscal_periods'
              ? (options.periods ?? PERIODS)
              : table === 'transactions'
                ? filter.on !== undefined
                  ? rows.filter((r) => r.date === filter.on).map(({ amount, balance_after }) => ({ amount, balance_after }))
                  : rows.filter((r) => (!filter.gte || r.date >= filter.gte) && (!filter.lte || r.date <= filter.lte))
                : []
          return answer(data).then(resolve, reject)
        },
      }
      return chain
    },
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args })
      if (options.factsError) return answer(null, { message: options.factsError })
      return answer(
        options.facts ?? {
          history_start: null,
          rows_count: 0,
          rows_total: 0,
          unbooked_count: 0,
          unbooked_total: 0,
          ignored_count: 0,
          ignored_total: 0,
        },
      )
    },
  }
  return { supabase: supabase as never, rpcCalls, rowReads }
}

/** The trial balance answers 1930 = `balances[toDate]` for the fiscal period it is asked about. */
function bookedOn(balances: Record<string, number>) {
  trialBalanceMock.mockImplementation((_s: unknown, _c: unknown, _period: string, opts: { toDate: string }) => {
    const amount = balances[opts.toDate]
    if (amount === undefined) throw new Error(`unexpected trial balance read for ${opts.toDate}`)
    const debit = amount >= 0 ? amount : 0
    const credit = amount < 0 ? -amount : 0
    return Promise.resolve({
      rows: [
        {
          account_number: '1930',
          account_name: 'Företagskonto',
          account_class: 1,
          opening_debit: 0,
          opening_credit: 0,
          period_debit: debit,
          period_credit: credit,
          closing_debit: debit,
          closing_credit: credit,
        },
      ],
      totalDebit: debit,
      totalCredit: credit,
      isBalanced: true,
    })
  })
}

/** A UUID: the bank-row reads assert the scope's shape. */
const CASH_ID = '11111111-1111-4111-8111-111111111111'

function account(overrides: Partial<BankBalanceCheckAccount> = {}): BankBalanceCheckAccount {
  return {
    id: CASH_ID,
    ledger_account: '1930',
    currency: 'SEK',
    is_primary: true,
    balance: 1000,
    balance_updated_at: '2026-10-26T10:00:00Z',
    balance_reference: null,
    ...overrides,
  }
}

describe('checkBankBalance', () => {
  beforeEach(() => {
    trialBalanceMock.mockReset()
  })

  it('refuses without a balance from the bank', async () => {
    const { supabase } = client()
    expect(await checkBankBalance(supabase, COMPANY, account({ balance: null }))).toEqual({
      check: null,
      refusal: 'NO_BANK_BALANCE',
    })
    expect(await checkBankBalance(supabase, COMPANY, account({ balance_updated_at: null }))).toEqual({
      check: null,
      refusal: 'NO_BANK_BALANCE',
    })
  })

  it('refuses an account kept in another currency than the ledger', async () => {
    const { supabase } = client()
    const result = await checkBankBalance(supabase, COMPANY, account({ currency: 'EUR' }))
    expect(result).toEqual({ check: null, refusal: 'FOREIGN_CURRENCY_ACCOUNT' })
    expect(trialBalanceMock).not.toHaveBeenCalled()
  })

  // NO_BANK_BALANCE has the sign-off hold a stated balance against the books:
  // 700 EUR against 7 000 kronor.
  it('refuses it for its currency also when the bank has no balance for it', async () => {
    const { supabase } = client()
    expect(await checkBankBalance(supabase, COMPANY, account({ currency: 'EUR', balance: null }))).toEqual({
      check: null,
      refusal: 'FOREIGN_CURRENCY_ACCOUNT',
    })
  })

  it('a currency that could not be read, on the account or the company, is never the ledger\'s', async () => {
    expect(await isKeptInForeignCurrency(client().supabase, COMPANY, 'SEK')).toBe(false)
    expect(await isKeptInForeignCurrency(client().supabase, COMPANY, null)).toBe(false) // no currency on the row is SEK
    expect(await isKeptInForeignCurrency(client({ ledgerCurrency: null }).supabase, COMPANY, 'SEK')).toBe(true)
    await expect(isKeptInForeignCurrency(client({ companyError: 'statement timeout' }).supabase, COMPANY, 'SEK')).rejects.toThrow('statement timeout')
    await expect(checkBankBalance(client({ companyError: 'statement timeout' }).supabase, COMPANY, account())).rejects.toThrow('statement timeout')
  })

  it('refuses a bank day before the first fiscal year, or a company with none', async () => {
    const early = client({ periods: [{ id: 'fy-2027', period_start: '2027-01-01', period_end: '2027-12-31' }] })
    expect(await checkBankBalance(early.supabase, COMPANY, account())).toEqual({ check: null, refusal: 'NO_FISCAL_PERIOD' })
    expect(await checkBankBalance(client({ periods: [] }).supabase, COMPANY, account())).toEqual({ check: null, refusal: 'NO_FISCAL_PERIOD' })
  })

  // A year is opened by its first booking, and the bank's day moves on without it.
  it('reads the closing balance of the last year on a bank day after it', async () => {
    const { supabase, rpcCalls } = client({ periods: [PERIODS[0]] })
    bookedOn({ '2025-12-31': 900 })
    const result = await checkBankBalance(supabase, COMPANY, account())
    expect(result.check).toMatchObject({ as_of: '2026-10-26', bank_balance: 1000, booked_balance: 900, difference: 100 })
    expect(trialBalanceMock).toHaveBeenCalledWith(expect.anything(), COMPANY, 'fy-2025', expect.objectContaining({ toDate: '2025-12-31' }))
    // The bank's rows through its own day: the unbooked ones of the new year are what the difference is.
    expect(rpcCalls[0].args).toMatchObject({ p_through: '2026-10-26' })
  })

  it('splits the difference into unbooked rows, the bank before its history and the rest, to the öre', async () => {
    const { supabase, rpcCalls } = client({
      facts: {
        history_start: '2026-06-01',
        rows_total: 600,
        unbooked_count: 2,
        unbooked_total: 150,
        ignored_count: 1,
        ignored_total: -50,
      },
    })
    bookedOn({ '2026-10-26': 700, '2026-05-31': 300 })

    const result = await checkBankBalance(supabase, COMPANY, account())

    expect(result.refusal).toBeNull()
    expect(result.check).toEqual({
      as_of: '2026-10-26',
      fetched_at: '2026-10-26T10:00:00Z',
      balance_type: null,
      bank_balance: 1000,
      booked_balance: 700,
      difference: 300,
      unbooked: { count: 2, total: 150 },
      // The bank held 1000 - 600 = 400 before its first row; the books 300.
      before_history: { history_start: '2026-06-01', bank_balance: 400, booked_balance: 300, difference: 100 },
      ignored: { count: 1, total: -50 },
      rest: 50,
    })
    const check = result.check!
    expect(check.unbooked.total + check.before_history!.difference + check.rest).toBe(check.difference)
    expect(rpcCalls).toEqual([
      {
        name: 'get_bank_balance_facts',
        args: {
          p_company_id: COMPANY,
          p_cash_account_id: CASH_ID,
          p_include_unassigned: true,
          p_currency: 'SEK',
          p_through: '2026-10-26',
        },
      },
    ])
    // Both sides as the balance sheet reads them: the period holding each day.
    expect(trialBalanceMock.mock.calls.map((c) => [c[2], c[3]])).toEqual(
      expect.arrayContaining([
        ['fy-2026', { closingEntry: 'include', toDate: '2026-10-26' }],
        ['fy-2026', { closingEntry: 'include', toDate: '2026-05-31' }],
      ]),
    )
  })

  it('reads both sides on the Stockholm day of the fetch', async () => {
    // 23:30 UTC on 25 October is 00:30 on the 26th in Stockholm (CET).
    const { supabase, rpcCalls } = client()
    bookedOn({ '2026-10-26': 1000 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance_updated_at: '2026-10-25T23:30:00Z' }))
    expect(result.check?.as_of).toBe('2026-10-26')
    expect(rpcCalls[0].args.p_through).toBe('2026-10-26')
    expect(result.check?.difference).toBe(0)
  })

  it('reads both sides on the bank\'s own day when it gave one with this balance', async () => {
    // The bank's closingBooked figure is the close of the 25th; a 300 kr
    // verifikat on the 26th is not in it and must not count as a difference.
    const { supabase, rpcCalls } = client()
    bookedOn({ '2026-10-25': 1000 })
    const result = await checkBankBalance(
      supabase,
      COMPANY,
      account({ balance_reference: { date: '2026-10-25', type: 'closingBooked', fetched_at: '2026-10-26T10:00:00+00:00' } }),
    )
    expect(result.check).toMatchObject({ as_of: '2026-10-25', fetched_at: '2026-10-26T10:00:00Z', balance_type: 'closingBooked', difference: 0 })
    expect(rpcCalls[0].args.p_through).toBe('2026-10-25')
  })

  it('counts nothing booked before the first fiscal year', async () => {
    // The bank's history starts on the first day of the company's first year:
    // the day before lies before every fiscal year, where nothing can be booked.
    const { supabase } = client({
      facts: { history_start: '2025-01-01', rows_total: 800, unbooked_count: 0, unbooked_total: 0, ignored_count: 0, ignored_total: 0 },
    })
    bookedOn({ '2026-10-26': 800 })
    const result = await checkBankBalance(supabase, COMPANY, account())
    expect(result.check?.before_history).toEqual({
      history_start: '2025-01-01',
      bank_balance: 200,
      booked_balance: 0,
      difference: 200,
    })
    expect(result.check?.rest).toBe(0)
  })

  it('has no history part without a bank row, and the rest is the whole difference', async () => {
    const { supabase } = client()
    bookedOn({ '2026-10-26': 0 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 25000, is_primary: false }))
    expect(result.check).toMatchObject({ difference: 25000, before_history: null, rest: 25000 })
  })

  it('rounds every part to the öre', async () => {
    const { supabase } = client({
      facts: { history_start: '2026-02-01', rows_total: 0.1 + 0.2, unbooked_count: 1, unbooked_total: 0.1, ignored_count: 0, ignored_total: 0 },
    })
    bookedOn({ '2026-10-26': 0.2, '2026-01-31': 0 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: '0.70' }))
    expect(result.check).toMatchObject({
      bank_balance: 0.7,
      difference: 0.5,
      unbooked: { count: 1, total: 0.1 },
      before_history: { bank_balance: 0.4, booked_balance: 0, difference: 0.4 },
      rest: 0,
    })
  })

  it('throws when a read fails rather than reporting a difference', async () => {
    const { supabase } = client({ factsError: 'permission denied' })
    await expect(checkBankBalance(supabase, COMPANY, account())).rejects.toThrow('Kunde inte läsa bankens transaktioner')
  })
})

describe('checkBankBalance on a given day', () => {
  const ID = CASH_ID
  // The bank's rows, listed out of order on the 31st: 1 000 at the start of
  // the month, 1 500 after the 30th, 1 250 at the end of the 31st.
  const ROWS: BankRow[] = [
    { date: '2026-10-31', amount: 50, balance_after: 1250 },
    { date: '2026-10-30', amount: 500, balance_after: 1500 },
    { date: '2026-10-31', amount: -300, balance_after: 1200 },
    { date: '2026-11-03', amount: 100, balance_after: 1350 },
  ]

  beforeEach(() => {
    trialBalanceMock.mockReset()
  })

  it('reads the bank at the end of the day from the balance after its last row, and both sides on that day', async () => {
    const { supabase, rpcCalls } = client({ rows: ROWS })
    bookedOn({ '2026-10-31': 1250 })
    const result = await checkBankBalance(supabase, COMPANY, account({ id: ID }), { on: '2026-10-31' })
    expect(result.refusal).toBeNull()
    expect(result.check).toMatchObject({
      as_of: '2026-10-31',
      fetched_at: null,
      balance_type: null,
      bank_balance: 1250,
      booked_balance: 1250,
      difference: 0,
    })
    expect(rpcCalls[0].args.p_through).toBe('2026-10-31')
  })

  it('carries the last day with rows over a quiet day, once the history reaches past it', async () => {
    const { supabase } = client({ rows: ROWS })
    bookedOn({ '2026-11-01': 1000 })
    const result = await checkBankBalance(supabase, COMPANY, account({ id: ID }), { on: '2026-11-01' })
    expect(result.check).toMatchObject({ as_of: '2026-11-01', bank_balance: 1250, booked_balance: 1000, difference: 250 })
  })

  it('has no balance for a day the history has not reached yet', async () => {
    // The feed stops on the 31st and the bank reported no later balance:
    // rows still to come could move the 2nd.
    const { supabase } = client({ rows: ROWS.filter((r) => r.date <= '2026-10-31') })
    const result = await checkBankBalance(supabase, COMPANY, account({ id: ID, balance: null }), { on: '2026-11-02' })
    expect(result).toEqual({ check: null, refusal: 'NO_BANK_BALANCE' })
    expect(trialBalanceMock).not.toHaveBeenCalled()
  })

  it('has no balance when the day\'s rows carry none, or before the first row', async () => {
    const withoutBalance = ROWS.map((r) => (r.date === '2026-10-31' && r.amount === 50 ? { ...r, balance_after: null } : r))
    const { supabase } = client({ rows: withoutBalance })
    expect(await checkBankBalance(supabase, COMPANY, account({ id: ID }), { on: '2026-10-31' })).toEqual({
      check: null,
      refusal: 'NO_BANK_BALANCE',
    })
    const { supabase: early } = client({ rows: ROWS })
    expect(await checkBankBalance(early, COMPANY, account({ id: ID }), { on: '2026-10-01' })).toEqual({
      check: null,
      refusal: 'NO_BANK_BALANCE',
    })
  })

  it('takes the balance the bank reported when it is for that very day, without reading its rows for the day', async () => {
    const { supabase, rowReads } = client({ rows: ROWS })
    bookedOn({ '2026-10-26': 1000 })
    const result = await checkBankBalance(supabase, COMPANY, account({ id: ID }), { on: '2026-10-26' })
    expect(result.check).toMatchObject({ as_of: '2026-10-26', fetched_at: '2026-10-26T10:00:00Z', bank_balance: 1000 })
    // The one read that dates the bank's balance (it named no day), none for the day's balance.
    expect(rowReads.count).toBe(1)
  })

  it('ends a day that nets to zero where the day before it ended', async () => {
    // The 4th: +200 and -200 from 1 350 (the 3rd's end), which its rows alone cannot place.
    const netZero: BankRow[] = [
      ...ROWS,
      { date: '2026-11-04', amount: -200, balance_after: 1350 },
      { date: '2026-11-04', amount: 200, balance_after: 1550 },
      { date: '2026-11-05', amount: 10, balance_after: 1360 },
    ]
    const { supabase } = client({ rows: netZero })
    bookedOn({ '2026-11-04': 1350 })
    const result = await checkBankBalance(supabase, COMPANY, account({ id: ID }), { on: '2026-11-04' })
    expect(result.check).toMatchObject({ as_of: '2026-11-04', bank_balance: 1350, booked_balance: 1350, difference: 0 })
  })

  it('has no balance for a day that nets to zero when the day before cannot have been its start', async () => {
    // The 3rd ended on 1 350, but the 4th's rows start from 1 550 or 1 750: a row is missing.
    const gap: BankRow[] = [
      ...ROWS,
      { date: '2026-11-04', amount: 200, balance_after: 1750 },
      { date: '2026-11-04', amount: -200, balance_after: 1550 },
      { date: '2026-11-05', amount: 10, balance_after: 1560 },
    ]
    const { supabase } = client({ rows: gap })
    expect(await checkBankBalance(supabase, COMPANY, account({ id: ID }), { on: '2026-11-04' })).toEqual({
      check: null,
      refusal: 'NO_BANK_BALANCE',
    })
  })
})

describe('checkBankBalance on a balance the bank named no day for', () => {
  // Read at 22:18 in Stockholm on 9 December: the 8th ended on 3 000 after
  // its last row, the 9th on 1 500 (-2 000, then +500, listed out of order).
  const AT = '2026-12-09T21:18:00Z'
  const ROWS: BankRow[] = [
    { date: '2026-12-08', amount: 4000, balance_after: 5000 },
    { date: '2026-12-08', amount: -2000, balance_after: 3000 },
    { date: '2026-12-09', amount: 500, balance_after: 3500 },
    { date: '2026-12-09', amount: -2000, balance_after: 1500 },
  ]

  beforeEach(() => {
    trialBalanceMock.mockReset()
  })

  it('dates a balance that is the close of the day before by the bank\'s own rows', async () => {
    // Every row is booked. Dated by the fetch, the 9th's rows counted on the book side only.
    const { supabase, rpcCalls } = client({ rows: ROWS })
    bookedOn({ '2026-12-08': 3000, '2026-12-09': 1500 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 3000, balance_updated_at: AT }))
    expect(result.check).toMatchObject({ as_of: '2026-12-08', fetched_at: AT, balance_type: null, bank_balance: 3000, booked_balance: 3000, difference: 0 })
    expect(rpcCalls[0].args.p_through).toBe('2026-12-08')
  })

  it('keeps the fetch day when the balance is the end of the fetch day\'s rows', async () => {
    const { supabase } = client({ rows: ROWS })
    bookedOn({ '2026-12-09': 1500 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 1500, balance_updated_at: AT }))
    expect(result.check).toMatchObject({ as_of: '2026-12-09', difference: 0 })
  })

  it('keeps the fetch day when no day\'s rows end on the balance', async () => {
    const { supabase } = client({ rows: ROWS })
    bookedOn({ '2026-12-09': 1500 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 1400, balance_updated_at: AT }))
    expect(result.check).toMatchObject({ as_of: '2026-12-09', difference: -100 })
  })

  it('keeps the fetch day when the only day that ends on the balance lies more than five days back', async () => {
    const old: BankRow[] = [{ date: '2026-12-03', amount: 3000, balance_after: 3000 }]
    const { supabase } = client({ rows: old })
    bookedOn({ '2026-12-09': 3000 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 3000, balance_updated_at: AT }))
    expect(result.check).toMatchObject({ as_of: '2026-12-09', difference: 0 })
  })

  it('takes the latest day that ends on the balance', async () => {
    // The 7th ended on 3 000 too; the 8th is the newer.
    const rows: BankRow[] = [{ date: '2026-12-07', amount: 3000, balance_after: 3000 }, ...ROWS]
    const { supabase } = client({ rows })
    bookedOn({ '2026-12-08': 3000 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 3000, balance_updated_at: AT }))
    expect(result.check?.as_of).toBe('2026-12-08')
  })

  it('keeps the fetch day on a quiet account whose latest rows end on the balance', async () => {
    // Nothing moved since the 5th: the balance holds through the fetch, so a
    // verifikat booked on the account since still shows as a difference.
    const { supabase } = client({ rows: [{ date: '2026-12-05', amount: 3000, balance_after: 3000 }] })
    bookedOn({ '2026-12-09': 8000 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 3000, balance_updated_at: AT }))
    expect(result.check).toMatchObject({ as_of: '2026-12-09', difference: -5000 })
  })

  it('keeps the fetch day when the later rows net to zero from the balance', async () => {
    const rows: BankRow[] = [
      { date: '2026-12-05', amount: 3000, balance_after: 3000 },
      { date: '2026-12-08', amount: 500, balance_after: 3000 },
      { date: '2026-12-08', amount: -500, balance_after: 2500 },
    ]
    const { supabase } = client({ rows })
    bookedOn({ '2026-12-09': 8000 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 3000, balance_updated_at: AT }))
    expect(result.check).toMatchObject({ as_of: '2026-12-09', difference: -5000 })
  })

  it('dates the balance the day before the rows that moved it, past the quiet days', async () => {
    const rows: BankRow[] = [
      { date: '2026-12-05', amount: 3000, balance_after: 3000 },
      { date: '2026-12-08', amount: -1500, balance_after: 1500 },
    ]
    const { supabase } = client({ rows })
    bookedOn({ '2026-12-07': 3000 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 3000, balance_updated_at: AT }))
    expect(result.check).toMatchObject({ as_of: '2026-12-07', difference: 0 })
  })

  it('keeps the fetch day when the later rows did not start from the balance', async () => {
    // The bank booked the 8th's row first and the row dated the 7th after it:
    // the 7th ends on the balance, but the 8th never began from it.
    const rows: BankRow[] = [
      { date: '2026-12-07', amount: -200, balance_after: 1000 },
      { date: '2026-12-08', amount: 500, balance_after: 1200 },
    ]
    const { supabase } = client({ rows })
    bookedOn({ '2026-12-09': 1000 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 1000, balance_updated_at: AT }))
    expect(result.check).toMatchObject({ as_of: '2026-12-09', difference: 0 })
  })

  it('keeps the fetch day when a later row carries no balance of its own', async () => {
    const rows: BankRow[] = [
      { date: '2026-12-05', amount: 3000, balance_after: 3000 },
      { date: '2026-12-08', amount: -500, balance_after: null },
    ]
    const { supabase } = client({ rows })
    bookedOn({ '2026-12-09': 3000 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 3000, balance_updated_at: AT }))
    expect(result.check).toMatchObject({ as_of: '2026-12-09', difference: 0 })
  })

  it('still has a balance for a sign-off through the fetch day when the rows date the balance earlier', async () => {
    // Read 00:30 on the 10th in Stockholm; the balance is the 8th's close.
    const at = '2026-12-09T23:30:00Z'
    const { supabase } = client({ rows: ROWS })
    bookedOn({ '2026-12-10': 1500 })
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 3000, balance_updated_at: at }), { on: '2026-12-10' })
    expect(result.refusal).toBeNull()
    expect(result.check).toMatchObject({ as_of: '2026-12-10', bank_balance: 1500, difference: 0 })
  })

  it('never dates by the rows a balance the bank gave its own day for', async () => {
    const { supabase, rowReads } = client({ rows: ROWS })
    bookedOn({ '2026-12-09': 1500 })
    const reference = { date: '2026-12-09', type: 'interimBooked', fetched_at: AT }
    const result = await checkBankBalance(supabase, COMPANY, account({ balance: 3000, balance_updated_at: AT, balance_reference: reference }))
    expect(result.check).toMatchObject({ as_of: '2026-12-09', balance_type: 'interimBooked' })
    expect(rowReads.count).toBe(0)
  })
})

describe('dayEndBalance', () => {
  it('finds the end of the day whatever order the rows come in', () => {
    const rows = [
      { amount: 50, balance_after: 1250 },
      { amount: -300, balance_after: 1200 },
      { amount: 100, balance_after: 1500 },
    ]
    expect(dayEndBalance(rows)).toBe(1250)
    expect(dayEndBalance([...rows].reverse())).toBe(1250)
    expect(dayEndBalance([{ amount: '12.10', balance_after: '1000.10' }])).toBe(1000.1)
  })

  it('counts a row the feed delivered twice once', () => {
    expect(dayEndBalance([{ amount: 100, balance_after: 1100 }, { amount: 100, balance_after: 1100 }])).toBe(1100)
  })

  it('gives no balance when a row has none, when the chain breaks, or when the day nets to zero', () => {
    expect(dayEndBalance([])).toBeNull()
    expect(dayEndBalance([{ amount: 100, balance_after: 1100 }, { amount: 50, balance_after: null }])).toBeNull()
    // Two rows that start from nothing on the day: a row is missing between them.
    expect(dayEndBalance([{ amount: 100, balance_after: 1100 }, { amount: 50, balance_after: 2050 }])).toBeNull()
    // +100 and -100: either row could be the last.
    expect(dayEndBalance([{ amount: 100, balance_after: 1100 }, { amount: -100, balance_after: 1000 }])).toBeNull()
  })
})

describe('bankBalanceDay', () => {
  const at = '2026-10-26T10:00:00.123Z'
  const ref = (overrides: Record<string, unknown> = {}) => ({ date: '2026-10-23', type: 'CLBD', fetched_at: '2026-10-26T10:00:00.123+00:00', ...overrides })

  it('takes the bank\'s day and type when the reference came with this balance', () => {
    expect(bankBalanceDay(at, ref())).toEqual({ date: '2026-10-23', type: 'CLBD' })
    expect(bankBalanceDay(at, ref({ date: '2026-10-26', type: null }))).toEqual({ date: '2026-10-26', type: null })
  })

  it.each(['openingBooked', 'OPBD', 'opbd'])('takes an opening balance (%s) as the end of the day before the one it opens', (type) => {
    expect(bankBalanceDay(at, ref({ date: '2026-10-26', type }))).toEqual({ date: '2026-10-25', type })
    expect(bankBalanceDay(at, ref({ date: '2026-03-01', type }))).toEqual({ date: '2026-02-28', type })
  })

  it.each([
    ['no reference', null],
    ['a reference from an earlier balance', ref({ fetched_at: '2026-10-25T10:00:00+00:00' })],
    ['a day after the fetch', ref({ date: '2026-10-27' })],
    ['an impossible day', ref({ date: '2026-02-30' })],
    ['a timestamp for a day', ref({ date: '2026-10-23T00:00:00Z' })],
    ['no stamp', ref({ fetched_at: undefined })],
    ['a bare string', '2026-10-23'],
  ])('falls back to the Stockholm day of the fetch on %s', (_label, reference) => {
    expect(bankBalanceDay(at, reference)).toEqual({ date: '2026-10-26', type: null })
  })
})
