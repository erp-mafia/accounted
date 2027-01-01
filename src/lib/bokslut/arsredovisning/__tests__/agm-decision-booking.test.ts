import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { CarryEntry } from '@/lib/core/bookkeeping/prior-result-guard'
import { agmDecisionBooking, agmDecisionBookingStatus } from '../agm-decision-booking'

const accounts = { result: '2099', carry: '2098', retained: '2091' }

let number = 0
/** An entry from [account, debit, credit] lines. */
function entry(sourceType: string, ...lines: Array<[string, number, number]>): CarryEntry {
  number += 1
  return {
    sourceType,
    voucher: `A${number}`,
    lines: lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
  }
}

describe('agmDecisionBookingStatus', () => {
  const lossOpening = { result: -5400, carry: 0 }
  const lossOmforing = entry('result_appropriation', ['2098', 5400, 0], ['2099', 0, 5400])
  const lossCarriedForward = entry('manual', ['2091', 5400, 0], ['2098', 0, 5400])
  const profitOpening = { result: 1000, carry: 0 }
  const profitOmforing = entry('result_appropriation', ['2099', 1000, 0], ['2098', 0, 1000])

  it('reads a loss carried forward by a verifikat of its own as booked', () => {
    const entries = [lossOmforing, lossCarriedForward]
    expect(agmDecisionBookingStatus({ accounts, opening: lossOpening, entries, dividend: 0 })).toBe('booked')
  })

  it('is not booked while the result waits on the carry or still on årets resultat', () => {
    expect(agmDecisionBookingStatus({ accounts, opening: lossOpening, entries: [lossOmforing], dividend: 0 })).toBe('not_booked')
    expect(agmDecisionBookingStatus({ accounts, opening: lossOpening, entries: [], dividend: 0 })).toBe('not_booked')
  })

  it('reads a result moved straight to balanserat resultat as booked', () => {
    const entries = [entry('manual', ['2099', 1000, 0], ['2091', 0, 1000])]
    expect(agmDecisionBookingStatus({ accounts, opening: profitOpening, entries, dividend: 0 })).toBe('booked')
  })

  it('wants both the dividend and the rest of the result booked', () => {
    const dividend = entry('manual', ['2098', 400, 0], ['2898', 0, 400])
    const rest = entry('manual', ['2098', 600, 0], ['2091', 0, 600])
    const all = entry('manual', ['2098', 1000, 0], ['2091', 0, 1000])
    const status = (...entries: CarryEntry[]) =>
      agmDecisionBookingStatus({ accounts, opening: profitOpening, entries: [profitOmforing, ...entries], dividend: 400 })
    expect(status(dividend)).toBe('not_booked')
    expect(status(dividend, rest)).toBe('booked')
    // All of it carried forward: the dividend is missing.
    expect(status(all)).toBe('not_booked')
    // Taken from balanserat resultat after the whole result was moved there.
    expect(status(all, entry('manual', ['2091', 400, 0], ['2898', 0, 400]))).toBe('booked')
  })

  it('does not take a storno for a disposition', () => {
    // A reversed original is not posted any more, so only its storno is read.
    const entries = [lossOmforing, entry('storno', ['2098', 5400, 0], ['2091', 0, 5400])]
    expect(agmDecisionBookingStatus({ accounts, opening: lossOpening, entries, dividend: 0 })).toBe('not_booked')
  })

  it('leaves an older result on the carry out of this decision', () => {
    const opening = { result: -5400, carry: -2500.5 }
    expect(agmDecisionBookingStatus({ accounts, opening, entries: [lossOmforing], dividend: 0 })).toBe('not_booked')
    expect(agmDecisionBookingStatus({ accounts, opening, entries: [lossOmforing, lossCarriedForward], dividend: 0 })).toBe('booked')
  })

  it('wants the carry emptied when the result came in on it', () => {
    const opening = { result: 0, carry: 1000 }
    const moved = entry('manual', ['2098', 1000, 0], ['2091', 0, 1000])
    expect(agmDecisionBookingStatus({ accounts, opening, entries: [], dividend: 0 })).toBe('not_booked')
    expect(agmDecisionBookingStatus({ accounts, opening, entries: [moved], dividend: 0 })).toBe('booked')
  })

  it('says nothing once the result is moved when the stämma decided otherwise: the dividend is not known', () => {
    const moved = entry('manual', ['2098', 1000, 0], ['2091', 0, 1000])
    const status = (...entries: CarryEntry[]) =>
      agmDecisionBookingStatus({ accounts, opening: profitOpening, entries: [profitOmforing, ...entries], dividend: null })
    expect(status()).toBe('not_booked')
    expect(status(moved)).toBeNull()
  })

  it('leaves the closing of the year after out', () => {
    const entries = [lossOmforing, lossCarriedForward, entry('year_end', ['8999', 3000, 0], ['2099', 0, 3000])]
    expect(agmDecisionBookingStatus({ accounts, opening: lossOpening, entries, dividend: 0 })).toBe('booked')
  })
})

describe('agmDecisionBooking', () => {
  const COMPANY = 'company-1'
  const YEAR = { id: 'year', company_id: COMPANY, period_start: '2025-07-01', period_end: '2026-06-30', previous_period_id: null }
  const NEXT = {
    id: 'next',
    company_id: COMPANY,
    period_start: '2026-07-01',
    period_end: '2027-06-30',
    previous_period_id: 'year',
    opening_balance_entry_id: 'ib',
  }
  type Row = Record<string, unknown>
  const posted = (id: string, source_type: string, voucher_number: number): Row => ({
    id,
    company_id: COMPANY,
    fiscal_period_id: 'next',
    status: 'posted',
    source_type,
    voucher_series: 'A',
    voucher_number,
  })
  const line = (journal_entry_id: string, account_number: string, debit_amount: number, credit_amount: number): Row => ({
    id: `${journal_entry_id}-${account_number}`,
    journal_entry_id,
    account_number,
    debit_amount,
    credit_amount,
  })

  function read(options: { narrative?: Row | null; entityType?: string; periods?: Row[]; decision?: boolean } = {}) {
    const narrative = {
      company_id: COMPANY,
      fiscal_period_id: 'year',
      agm_date: '2026-12-30',
      agm_disposition_outcome: 'proposal_approved',
      agm_disposition_decision: null,
      proposed_dividend: null,
    }
    const { supabase } = createRowsMockSupabase({
      companies: [{ id: COMPANY, entity_type: options.entityType ?? 'aktiebolag' }],
      fiscal_periods: options.periods ?? [YEAR, NEXT],
      arsredovisning_narratives: options.narrative === null ? [] : [{ ...narrative, ...options.narrative }],
      journal_entries: [
        posted('ib', 'opening_balance', 1),
        posted('omforing', 'result_appropriation', 1),
        ...(options.decision === false ? [] : [posted('decision', 'manual', 2)]),
      ],
      journal_entry_lines: [
        line('ib', '2091', 7000, 0),
        line('ib', '2099', 5400, 0),
        line('omforing', '2098', 5400, 0),
        line('omforing', '2099', 0, 5400),
        line('decision', '2091', 5400, 0),
        line('decision', '2098', 0, 5400),
      ],
    })
    return agmDecisionBooking(supabase as never, COMPANY, 'year')
  }

  it('reads the decision from the books of the year after', async () => {
    expect(await read()).toEqual({ status: 'booked', carry_account: '2098', retained_account: '2091' })
    expect((await read({ decision: false }))?.status).toBe('not_booked')
  })

  it('takes the dividend from the approved proposal', async () => {
    expect((await read({ narrative: { proposed_dividend: 500 } }))?.status).toBe('not_booked')
  })

  it('answers nothing before a stämma is recorded, and for a form without a carry', async () => {
    expect(await read({ narrative: null })).toBeNull()
    expect(await read({ narrative: { agm_disposition_outcome: null } })).toBeNull()
    expect(await read({ entityType: 'enskild_firma' })).toBeNull()
  })

  it('is not booked without a year after, and not known for a stämma held later than that year', async () => {
    expect((await read({ periods: [YEAR] }))?.status).toBe('not_booked')
    expect((await read({ narrative: { agm_date: '2027-08-15' } }))?.status).toBeNull()
  })
})
