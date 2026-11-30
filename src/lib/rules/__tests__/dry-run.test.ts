import { describe, it, expect } from 'vitest'
import { bookedAccounts, dryRunWindow, ruleDryRunFrom, type DryRunHit, type DryRunOutcome } from '../dry-run'

const WINDOW = { from: '2025-12-01', to: '2026-11-30' }

let seq = 0
function hit(outcome: DryRunOutcome, date = '2026-06-15'): DryRunHit {
  seq += 1
  return {
    row: { id: `tx-${String(seq).padStart(3, '0')}`, date, description: 'TELIA SVERIGE AB', amount: -499, currency: 'SEK' },
    outcome,
  }
}

function booked(accounts: string[], settlement: string | null = '1930', voucher: string | null = 'A12'): DryRunOutcome {
  return {
    kind: 'booked',
    journal_entry_id: `je-${accounts.join('-')}`,
    voucher,
    lines: accounts.map((account) => ({ account })),
    settlement_ledger: settlement,
  }
}

describe('dryRunWindow', () => {
  it('is the last twelve months up to and including today', () => {
    expect(dryRunWindow('2026-11-30')).toEqual({ from: '2025-12-01', to: '2026-11-30' })
    expect(dryRunWindow('2026-03-01')).toEqual({ from: '2025-03-02', to: '2026-03-01' })
  })
})

describe('bookedAccounts', () => {
  it('reads the business accounts: no bank, no moms, not the row’s own ledger', () => {
    expect(bookedAccounts([{ account: '6212' }, { account: '2641' }, { account: '1930' }], '1930')).toEqual(['6212'])
    // A card row: its own 2890 is its bank leg.
    expect(bookedAccounts([{ account: '6212' }, { account: '2641' }, { account: '2890' }], '2890')).toEqual(['6212'])
    // A bank row paying the card: 2890 is what it booked.
    expect(bookedAccounts([{ account: '2890' }, { account: '1930' }], '1930')).toEqual(['2890'])
  })

  it('keeps every business account of a reverse-charge purchase', () => {
    const lines = ['6540', '2645', '2614', '4535', '4598', '1930'].map((account) => ({ account }))
    expect(bookedAccounts(lines, '1930')).toEqual(['4535', '4598', '6540'])
  })

  it('reads the money ledger a transfer between own accounts moves to', () => {
    const lines = [{ account: '1940' }, { account: '1930' }]
    expect(bookedAccounts(lines, '1930')).toEqual(['1940'])
    // A row with no bank account of its own: both ledgers.
    expect(bookedAccounts(lines, null)).toEqual(['1930', '1940'])
  })
})

describe('ruleDryRunFrom', () => {
  it('counts the booked rows on the rule’s account as the same, the rest as different, and the open ones as waiting', () => {
    const result = ruleDryRunFrom({
      ruleAccount: '6212',
      window: WINDOW,
      hits: [
        hit(booked(['6212', '2641', '1930'])),
        hit(booked(['6212', '2641', '1930'])),
        hit(booked(['6540', '2641', '1930'], '1930', 'A40'), '2026-05-02'),
        hit({ kind: 'waiting' }),
        hit({ kind: 'left_out' }),
      ],
    })
    expect(result).toMatchObject({
      from_date: '2025-12-01',
      to_date: '2026-11-30',
      rule_account: '6212',
      hits: 4,
      same: 2,
      different: 1,
      waiting: 1,
      more_differences: 0,
    })
    expect(result.differences).toEqual([
      expect.objectContaining({ date: '2026-05-02', voucher: 'A40', booked_accounts: ['6540'], amount: -499 }),
    ])
  })

  it('counts a booking on the rule’s account as the same when it books other accounts beside it', () => {
    const lines = ['6540', '2645', '2614', '4535', '4598', '1930']
    const result = ruleDryRunFrom({ ruleAccount: '6540', window: WINDOW, hits: [hit(booked(lines))] })
    expect(result).toMatchObject({ hits: 1, same: 1, different: 0 })
  })

  it('lists the newest differing rows first, at most the cap, and counts the rest', () => {
    const hits = ['2026-01-10', '2026-09-01', '2026-03-05', '2026-09-01', '2026-07-20'].map((date) =>
      hit(booked(['6540', '1930']), date),
    )
    const result = ruleDryRunFrom({ ruleAccount: '6212', window: WINDOW, hits, listed: 3 })
    expect(result.different).toBe(5)
    expect(result.differences.map((d) => d.date)).toEqual(['2026-09-01', '2026-09-01', '2026-07-20'])
    // Same date: the order is stable on the row id.
    expect(result.differences[0].transaction_id < result.differences[1].transaction_id).toBe(true)
    expect(result.more_differences).toBe(2)
  })

  it('holds a transfer rule against the money ledger the verifikat moved to', () => {
    const result = ruleDryRunFrom({
      ruleAccount: '1940',
      window: WINDOW,
      hits: [hit(booked(['1940', '1930'])), hit(booked(['1950', '1930']), '2026-02-01')],
    })
    expect(result).toMatchObject({ same: 1, different: 1 })
    expect(result.differences[0].booked_accounts).toEqual(['1950'])
  })

  it('answers no hits with zeros', () => {
    expect(ruleDryRunFrom({ ruleAccount: '6212', window: WINDOW, hits: [] })).toMatchObject({
      hits: 0,
      same: 0,
      different: 0,
      waiting: 0,
      differences: [],
      more_differences: 0,
    })
  })
})
