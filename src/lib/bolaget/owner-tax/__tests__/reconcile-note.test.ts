import { describe, expect, it } from 'vitest'
import { reconcileLoanAccounts } from '../reconcile'
import { buildBoardLoansNote } from '../arl-note'
import type { OwnerLoanRow } from '../loans'

type Loan = Pick<OwnerLoanRow, 'id' | 'kind' | 'account' | 'outstanding' | 'status' | 'start_date' | 'repaid_on'>

function loan(over: Partial<Loan> = {}): Loan {
  return { id: 'loan-1', kind: 'loan', account: '2893', outstanding: 200_000, status: 'active', start_date: '2026-03-01', repaid_on: null, ...over }
}

describe('reconcileLoanAccounts', () => {
  it('a loan from an owner on 2893 matches the credit balance in the ledger', () => {
    const [row] = reconcileLoanAccounts([loan()], new Map([['2893', -200_000]]), '2026-12-31')
    expect(row).toEqual({ account: '2893', register_amount: 200_000, ledger_amount: 200_000, difference: 0, matches: true, owner_loan_ids: ['loan-1'], flag: null })
  })

  it('a loan to an owner on 1685 reads the debit balance; a difference is reported, not corrected', () => {
    const [row] = reconcileLoanAccounts([loan({ account: '1685', outstanding: 50_000 })], new Map([['1685', 30_000]]), '2026-12-31')
    expect(row).toMatchObject({ register_amount: 50_000, ledger_amount: 30_000, difference: -20_000, matches: false, flag: null })
  })

  it('2893 in debit means a närstående owes the company: flagged with or without a registered loan', () => {
    // Audit: no loan registered, 20 000 kr in debit on 2893.
    expect(reconcileLoanAccounts([], new Map([['2893', 20_000]]), '2026-11-30')).toEqual([
      { account: '2893', register_amount: 0, ledger_amount: -20_000, difference: -20_000, matches: false, owner_loan_ids: [], flag: 'owed_by_related' },
    ])
    // A loan of 50 000 from the owner registered, the ledger 20 000 in debit.
    const [row] = reconcileLoanAccounts([loan({ outstanding: 50_000 })], new Map([['2893', 20_000]]), '2026-11-30')
    expect(row).toMatchObject({ ledger_amount: -20_000, difference: -70_000, matches: false, flag: 'owed_by_related' })
  })

  it('a receivable on a scanned account the register does not hold is flagged; a scanned account at 0 is left out', () => {
    expect(reconcileLoanAccounts([], new Map([['1685', 35_000], ['1360', 0], ['2393', null]]), '2026-11-30')).toEqual([
      { account: '1685', register_amount: 0, ledger_amount: 35_000, difference: 35_000, matches: false, owner_loan_ids: [], flag: 'unregistered' },
    ])
    // More on 1685 than the loans registered on it.
    expect(reconcileLoanAccounts([loan({ account: '1685', outstanding: 10_000 })], new Map([['1685', 15_000]]), '2026-11-30')[0]).toMatchObject({ difference: 5_000, flag: 'unregistered' })
    // A loan from an owner booked on 2893 but not registered: a difference, not a flag.
    expect(reconcileLoanAccounts([], new Map([['2893', -40_000]]), '2026-11-30')[0]).toMatchObject({ ledger_amount: 40_000, difference: 40_000, flag: null })
  })

  it('sums the loans on one account; leaves out securities, repaid loans and loans not yet started', () => {
    const rows = reconcileLoanAccounts(
      [
        loan(),
        loan({ id: 'loan-2', outstanding: 100_000 }),
        loan({ id: 'loan-3', outstanding: 0, status: 'repaid', repaid_on: '2026-06-30' }),
        loan({ id: 'loan-4', start_date: '2027-01-15', outstanding: 999 }),
        loan({ id: 'sec-1', kind: 'security', account: null, outstanding: 75_000 }),
        loan({ id: 'loan-5', account: '2393', status: 'repaid', repaid_on: '2026-02-01', outstanding: 0, start_date: '2025-01-01' }),
      ],
      new Map([['2893', -300_000], ['2393', -10_000]]),
      '2026-12-31',
    )
    expect(rows).toEqual([
      { account: '2393', register_amount: 0, ledger_amount: 10_000, difference: 10_000, matches: false, owner_loan_ids: [], flag: null },
      { account: '2893', register_amount: 300_000, ledger_amount: 300_000, difference: 0, matches: true, owner_loan_ids: ['loan-1', 'loan-2'], flag: null },
    ])
  })

  it('a ledger read that failed is unknown, never a match', () => {
    expect(reconcileLoanAccounts([loan()], new Map([['2893', null]]), '2026-12-31')[0]).toMatchObject({ ledger_amount: null, difference: null, matches: null })
  })
})

describe('buildBoardLoansNote (ÅRL 5:18)', () => {
  it('no loan or security to the board or VD: no note', () => {
    expect(buildBoardLoansNote('2026-12-31', [])).toMatchObject({ applicable: false, text_sv: null, categories: [] })
  })

  it('amounts per category with interest and terms, no names', () => {
    const note = buildBoardLoansNote('2026-12-31', [
      { kind: 'loan', amount: 50_000, interest_rate: 3.5, terms: 'Amorteras månadsvis.', category: 'ceo' },
      { kind: 'loan', amount: 20_000, interest_rate: null, terms: null, category: 'board' },
      { kind: 'security', amount: 100_000, interest_rate: null, terms: null, category: 'board' },
    ])
    expect(note.applicable).toBe(true)
    expect(note.categories.map((c) => [c.category, c.loans_total, c.securities_total])).toEqual([
      ['board', 20_000, 100_000],
      ['ceo', 50_000, 0],
    ])
    expect(note.text_sv).toContain('lån till styrelseledamöter och styrelsesuppleanter med sammanlagt 20 000 kr')
    expect(note.text_sv).toContain('ställt säkerhet för styrelseledamöter och styrelsesuppleanter med sammanlagt 100 000 kr')
    expect(note.text_sv).toContain('verkställande direktör och vice verkställande direktör med sammanlagt 50 000 kr: 50 000 kr (räntesats 3,5 %, villkor: Amorteras månadsvis)')
  })

  it('a loan given and repaid during the year is in the note with the amount repaid (5:18 andra stycket)', () => {
    const note = buildBoardLoansNote('2026-12-31', [{ kind: 'loan', amount: 0, interest_rate: 3, terms: null, category: 'board', repaid_in_year: 50_000, repaid_on: '2026-06-30' }])
    expect(note.applicable).toBe(true)
    expect(note.categories[0]).toMatchObject({ category: 'board', loans_total: 0, repaid_total: 50_000 })
    expect(note.text_sv).toBe(
      'Under räkenskapsåret har bolaget lämnat lån till styrelseledamöter och styrelsesuppleanter som var återbetalda per 2026-12-31: ett lån (räntesats 3 %, återbetalt under räkenskapsåret 50 000 kr).',
    )
  })

  it('a partly repaid loan names what is owed and what was repaid; a loan from an earlier year repaid in full names the day', () => {
    const note = buildBoardLoansNote('2026-12-31', [
      { kind: 'loan', amount: 60_000, interest_rate: null, terms: null, category: 'ceo', repaid_in_year: 40_000, repaid_on: null },
      { kind: 'loan', amount: 0, interest_rate: 2, terms: null, category: 'ceo', repaid_in_year: null, repaid_on: '2026-03-15' },
    ])
    expect(note.text_sv).toContain('med sammanlagt 60 000 kr: 60 000 kr (ingen avtalad ränta, återbetalt under räkenskapsåret 40 000 kr); ett lån (räntesats 2 %, återbetalt i sin helhet 2026-03-15)')
  })
})
