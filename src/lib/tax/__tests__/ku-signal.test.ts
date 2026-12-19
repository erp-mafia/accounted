import { describe, it, expect } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { booksStartBefore, isOwnerLoanInterestAccount, kuSignalLines, kuSignalTriggers, ledgerDividendAmount, openingDebtDay, type KuLedgerRow, type KuSignalLine, type OtherYearDividend } from '../ku-signal'

function line(id: string, account: string, debit: number, credit: number, date = '2026-06-30'): KuSignalLine {
  return { journal_entry_id: id, account_number: account, debit_amount: debit, credit_amount: credit, entry_date: date }
}

describe('kuSignalTriggers', () => {
  it('an interest-free ägarlån is no trigger: the loan alone reports nothing (crm#1171)', () => {
    expect(kuSignalTriggers([
      line('in', '2393', 0, 4000),
      line('out', '2893', 1500, 0),
    ])).toEqual([])
  })

  it('interest added to the loan (D 84xx / K 2393) is', () => {
    expect(kuSignalTriggers([line('a', '8410', 2400, 0), line('a', '2393', 0, 2400)])).toEqual([
      { kind: 'owner_loan_interest', year: 2026, amount: 2400, interest_accounts: ['8410'], loan_accounts: ['2393'] },
    ])
  })

  it('interest paid with an amortisation (D 2893 + D 8429 / K 1930) is', () => {
    expect(kuSignalTriggers([line('a', '2893', 10000, 0), line('a', '8429', 350, 0)])).toEqual([
      { kind: 'owner_loan_interest', year: 2026, amount: 350, interest_accounts: ['8429'], loan_accounts: ['2893'] },
    ])
  })

  it('interest on a verifikat without a loan line cannot be told from bank interest and is not counted', () => {
    expect(kuSignalTriggers([line('a', '8410', 5000, 0)])).toEqual([])
  })

  it('sums per calendar year, newest first', () => {
    expect(kuSignalTriggers([
      line('a', '8410', 60, 0, '2025-06-30'), line('a', '2393', 0, 60, '2025-06-30'),
      line('b', '8410', 39.99, 0, '2025-12-31'), line('b', '2393', 0, 39.99, '2025-12-31'),
      line('c', '8410', 50, 0, '2026-06-30'), line('c', '2393', 0, 50, '2026-06-30'),
      line('d', '8410', 50, 0, '2026-12-31'), line('d', '2393', 0, 50, '2026-12-31'),
    ])).toEqual([
      { kind: 'owner_loan_interest', year: 2026, amount: 100, interest_accounts: ['8410'], loan_accounts: ['2393'] },
      { kind: 'owner_loan_interest', year: 2025, amount: 99.99, interest_accounts: ['8410'], loan_accounts: ['2393'] },
    ])
  })

  it('interest under 100 kr on an owner loan is still a trigger: SFL 17 kap. 4 § 2 exempts interest on konton only', () => {
    expect(kuSignalTriggers([line('a', '8410', 12, 0), line('a', '2393', 0, 12)])).toEqual([
      { kind: 'owner_loan_interest', year: 2026, amount: 12, interest_accounts: ['8410'], loan_accounts: ['2393'] },
    ])
  })

  it('a year whose interest nets to nothing is no trigger', () => {
    expect(kuSignalTriggers([
      line('a', '8410', 300, 0), line('a', '2393', 0, 300),
      line('b', '8410', 0, 300, '2026-07-01'), line('b', '2393', 300, 0, '2026-07-01'),
    ])).toEqual([])
  })

  it('leaves tax interest and supplier late interest out even beside a loan line', () => {
    expect(isOwnerLoanInterestAccount('8423')).toBe(false)
    expect(isOwnerLoanInterestAccount('8422')).toBe(false)
    expect(isOwnerLoanInterestAccount('8430')).toBe(false)
    expect(isOwnerLoanInterestAccount('8400')).toBe(true)
    expect(isOwnerLoanInterestAccount('8429')).toBe(true)
    expect(kuSignalTriggers([line('a', '8423', 500, 0), line('a', '2893', 0, 500)])).toEqual([])
  })

  it('skips excluded verifikat (the bokslutsverifikat)', () => {
    expect(kuSignalTriggers(
      [line('closing', '8410', 0, 900), line('closing', '2393', 900, 0)],
      { excludedEntryIds: new Set(['closing']) },
    )).toEqual([])
  })

  it('reports utdelning paid out, or decided when nothing is paid yet', () => {
    expect(kuSignalTriggers([line('d', '2898', 0, 80000), line('p', '2898', 80000, 0)])).toEqual([
      { kind: 'dividend', account_number: '2898', amount: 80000, has_register: false },
    ])
    expect(kuSignalTriggers([line('d', '2898', 0, 80000)], { hasRegister: true })).toEqual([
      { kind: 'dividend', account_number: '2898', amount: 80000, has_register: true },
    ])
  })

  describe('a dividend of an earlier year paid out late (crm#3042)', () => {
    /** One the register has before these lines, naming the verifikat given. */
    const earlier = (total_amount: number, payout_entry_id: string | null, decision_entry_id: string | null = null): OtherYearDividend => ({ total_amount, payout_entry_id, decision_entry_id })
    const late = line('late', '2898', 100000, 0, '2026-03-10')

    it('is no trigger on the verifikat it names, and leaves the other dividends of the window', () => {
      expect(kuSignalTriggers([late], { otherYearDividends: [earlier(100000, 'late')] })).toEqual([])
      expect(kuSignalTriggers([late, line('own', '2898', 30000, 0)], { otherYearDividends: [earlier(100000, 'late')] })).toMatchObject([{ kind: 'dividend', amount: 30000 }])
    })

    it('accounts for its own amount only: one transfer can pay this year\'s dividend too', () => {
      expect(kuSignalTriggers([line('both', '2898', 150000, 0)], { otherYearDividends: [earlier(100000, 'both')] })).toMatchObject([{ kind: 'dividend', amount: 50000 }])
    })

    it('still triggers for a payout of the same amount that it does not name', () => {
      expect(kuSignalTriggers([late], { otherYearDividends: [earlier(100000, null, 'decision-2024')] })).toMatchObject([{ kind: 'dividend', amount: 100000 }])
    })

    it('accounts for its decision when that was booked late as well', () => {
      const lines = [line('d', '2898', 0, 100000, '2025-01-05'), line('p', '2898', 100000, 0, '2025-02-01')]
      expect(kuSignalTriggers(lines, { otherYearDividends: [earlier(100000, 'p', 'd')] })).toEqual([])
      expect(kuSignalTriggers(lines.slice(0, 1), { otherYearDividends: [earlier(100000, null, 'd')] })).toEqual([])
    })

    it('a decision beside the payout it names is another dividend, whatever its amount', () => {
      const both = (decided: number) => [line('both', '2898', 100000, 0), line('both', '2898', 0, decided)]
      for (const decided of [150000, 100000, 40000]) {
        expect(kuSignalTriggers(both(decided), { otherYearDividends: [earlier(100000, 'both')] })).toMatchObject([{ kind: 'dividend', amount: decided }])
      }
    })

    it('keeps the interest on an owner loan booked in the same verifikat', () => {
      const lines = [line('late', '2898', 100000, 0), line('late', '2893', 5000, 0), line('late', '8410', 250, 0)]
      expect(kuSignalTriggers(lines, { otherYearDividends: [earlier(100000, 'late')] })).toEqual([
        { kind: 'owner_loan_interest', year: 2026, amount: 250, interest_accounts: ['8410'], loan_accounts: ['2893'] },
      ])
    })
  })

  describe('the opening balance the books start with: a dividend decided before them, in a year they do not say', () => {
    const opening = (amount: number): KuSignalLine => ({ ...line('ib', '2898', 0, amount, '2026-01-01'), is_opening_balance: true })

    it('triggers while the debt is unpaid, and once when it is paid out', () => {
      expect(kuSignalTriggers([opening(100000)])).toMatchObject([{ kind: 'dividend', amount: 100000 }])
      expect(kuSignalTriggers([opening(100000), line('p', '2898', 100000, 0)])).toMatchObject([{ kind: 'dividend', amount: 100000 }])
      expect(kuSignalTriggers([opening(100000), line('d', '2898', 0, 30000)])).toMatchObject([{ kind: 'dividend', amount: 130000 }])
    })

    it('is accounted for by a dividend of an earlier year paid out of it, up to its amount', () => {
      const paid = { total_amount: 100000, payout_entry_id: 'p', decision_entry_id: null }
      expect(kuSignalTriggers([opening(100000), line('p', '2898', 100000, 0)], { otherYearDividends: [paid] })).toEqual([])
      expect(kuSignalTriggers([opening(140000), line('p', '2898', 100000, 0)], { otherYearDividends: [paid] })).toMatchObject([{ kind: 'dividend', amount: 40000 }])
    })
  })

  describe('what one dividend does not account for, another never makes up for', () => {
    const opening = (debit: number, credit: number): KuSignalLine => ({ ...line('ib', '2898', debit, credit, '2026-03-01'), is_opening_balance: true })
    const other = (total_amount: number, payout_entry_id: string | null, decision_entry_id: string | null = null): OtherYearDividend => ({ total_amount, payout_entry_id, decision_entry_id })

    it('a dividend larger than the verifikat it names leaves the other payouts and decisions whole', () => {
      expect(ledgerDividendAmount([line('part', '2898', 60000, 0), line('own', '2898', 30000, 0)], [other(100000, 'part')])).toBe(30000)
      expect(ledgerDividendAmount([line('part', '2898', 0, 60000), line('own', '2898', 0, 30000)], [other(100000, null, 'part')])).toBe(30000)
    })

    it('nor does one paid out of the opening debt, or an opening balance the wrong way round', () => {
      expect(ledgerDividendAmount([opening(0, 60000), line('p', '2898', 100000, 0), line('own', '2898', 0, 30000)], [other(100000, 'p')])).toBe(30000)
      expect(ledgerDividendAmount([opening(0, 90000), line('part', '2898', 60000, 0)], [other(100000, 'part')])).toBe(30000)
      expect(ledgerDividendAmount([opening(20000, 0), line('own', '2898', 0, 30000)], [])).toBe(30000)
      expect(ledgerDividendAmount([opening(0, 100000), opening(20000, 0)], [])).toBe(80000)
    })

    it('one decided and paid here was never in the opening debt', () => {
      expect(ledgerDividendAmount([opening(0, 60000), line('d', '2898', 0, 100000), line('p', '2898', 100000, 0)], [other(100000, 'p', 'd')])).toBe(60000)
    })
  })
})

describe('openingDebtDay: the opening balance that alone says there is a dividend', () => {
  const row = (entry_date: string, source_type: string | null = 'manual', account_number = '2898'): KuLedgerRow => ({
    journal_entry_id: `${source_type}-${entry_date}`, account_number, debit_amount: 0, credit_amount: '100000.00', journal_entries: { entry_date, source_type },
  })
  const opening = (day: string, account?: string) => row(day, 'opening_balance', account)

  it.each<{ rows: KuLedgerRow[]; day: string | null; because: string }>([
    { rows: [opening('2026-03-01')], day: '2026-03-01', because: 'the books start with the debt' },
    { rows: [opening('2026-07-01'), opening('2026-03-01')], day: '2026-03-01', because: 'the first of two: the later one carries the same debt on' },
    { rows: [opening('2026-03-01'), row('2026-03-01'), row('2026-05-20')], day: '2026-03-01', because: 'postings from that day on' },
    { rows: [opening('2026-01-01')], day: null, because: "on the rows' first day the debt is older than they are" },
    { rows: [opening('2026-01-01'), opening('2026-03-01')], day: null, because: 'so is the one it is carried on to' },
    { rows: [row('2026-02-10'), opening('2026-03-01')], day: null, because: 'a posting before it is counted by itself' },
    { rows: [opening('2026-03-01', '2893'), row('2026-04-01')], day: null, because: 'an opening balance without 2898' },
    { rows: [], day: null, because: 'nothing at all' },
  ])('$because: $day', ({ rows, day }) => {
    expect(openingDebtDay(rows, '2026-01-01')).toBe(day)
  })

  it('booksStartBefore: whether there is an older verifikat, and never a no for a read that failed', async () => {
    const mock = createTableMockSupabase({ journal_entries: { data: { id: 'older' } } })
    const asked = () => booksStartBefore(mock.supabase as never, 'company-1', '2026-01-01')
    expect(await asked()).toBe(true)
    mock.setTable('journal_entries', { data: null })
    expect(await asked()).toBe(false)
    mock.setTable('journal_entries', { data: null, error: { message: 'statement timeout' } })
    await expect(asked()).rejects.toThrow(/statement timeout/)
  })

  it.each([
    { first: '2025-12-31', before: true },
    { first: '2026-01-01', before: false },
  ])('booksStartBefore 2026-01-01 when the first verifikat is of $first: $before', async ({ first, before }) => {
    const mock = createRowsMockSupabase({ journal_entries: [{ id: 'first', company_id: 'company-1', status: 'posted', entry_date: first }] })
    expect(await booksStartBefore(mock.supabase as never, 'company-1', '2026-01-01')).toBe(before)
  })

  it('is the only opening balance whose lines are kept, as amounts', () => {
    const rows = [opening('2026-03-01'), opening('2026-07-01'), row('2026-04-01')]
    expect(kuSignalLines(rows, '2026-03-01').map((l) => [l.entry_date, l.credit_amount, l.is_opening_balance])).toEqual([['2026-03-01', 100000, true], ['2026-04-01', 100000, false]])
    expect(kuSignalLines(rows, null).map((l) => l.entry_date)).toEqual(['2026-04-01'])
  })
})
