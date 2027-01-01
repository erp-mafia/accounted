import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { FetchedCarryEntry } from '@/lib/core/bookkeeping/prior-result-carry'
import { agmDecisionBooking, agmDecisionBookingStatus } from '../agm-decision-booking'

const AGM = '2026-12-30'

type Lines = Array<[string, number, number]>
let number = 0
/** An entry from [account, debit, credit] lines, booked on the day of the stämma. */
function entry(sourceType: string, ...lines: Lines): FetchedCarryEntry {
  number += 1
  return {
    id: `entry-${number}`,
    date: AGM,
    reversesId: null,
    sourceType,
    voucher: `A${number}`,
    lines: lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
  }
}
const manual = (...lines: Lines) => entry('manual', ...lines)

describe('agmDecisionBookingStatus', () => {
  const lossOmforing = entry('result_appropriation', ['2098', 5400, 0], ['2099', 0, 5400])
  const lossCarriedForward = manual(['2091', 5400, 0], ['2098', 0, 5400])
  const profitOmforing = entry('result_appropriation', ['2099', 1000, 0], ['2098', 0, 1000])
  const profitCarriedForward = manual(['2098', 1000, 0], ['2091', 0, 1000])

  const read = (opening: { result: number; carry: number }, dividend: number | null, entries: FetchedCarryEntry[]) =>
    agmDecisionBookingStatus({ accounts: { result: '2099', carry: '2098', retained: '2091' }, opening, entries, agmDate: AGM, dividend })
  const loss = (...entries: FetchedCarryEntry[]) => read({ result: -5400, carry: 0 }, 0, entries)
  /** A profit of 1000 and the dividend the stämma decided. */
  const profit = (dividend: number | null, ...entries: FetchedCarryEntry[]) => read({ result: 1000, carry: 0 }, dividend, entries)

  it('reads a loss carried forward by a verifikat of its own as booked', () => {
    expect(loss(lossOmforing, lossCarriedForward).status).toBe('booked')
  })

  it('is not booked while the result waits, and says on which account', () => {
    expect(loss(lossOmforing)).toMatchObject({ status: 'not_booked', from_account: '2098' })
    expect(loss()).toMatchObject({ status: 'not_booked', from_account: '2099' })
    // Booked against the carry before the result had been moved there.
    expect(loss(lossCarriedForward)).toMatchObject({ status: 'not_booked', from_account: '2099' })
  })

  it('reads a result moved straight to balanserat resultat as booked', () => {
    expect(profit(0, manual(['2099', 1000, 0], ['2091', 0, 1000])).status).toBe('booked')
  })

  it.each<[string, Lines]>([
    ['money put in on balanserat resultat', [['1930', 100, 0], ['2091', 0, 100]]],
    ['a contribution moved to balanserat resultat', [['2093', 100, 0], ['2091', 0, 100]]],
    ['a share capital reduction to balanserat resultat', [['2081', 100, 0], ['2091', 0, 100]]],
  ])('is not moved by %s', (_name, lines) => {
    expect(loss(lossOmforing, lossCarriedForward, manual(...lines)).status).toBe('booked')
    const dividend = manual(['2098', 400, 0], ['2898', 0, 400])
    const rest = manual(['2098', 600, 0], ['2091', 0, 600])
    expect(profit(400, profitOmforing, dividend, rest, manual(...lines)).status).toBe('booked')
  })

  it('reads a loss covered from another fund as booked', () => {
    expect(loss(lossOmforing, manual(['2097', 5400, 0], ['2098', 0, 5400])).status).toBe('booked')
  })

  it('wants both the dividend and the rest of the result booked', () => {
    const dividend = manual(['2098', 400, 0], ['2898', 0, 400])
    expect(profit(400, profitOmforing)).toMatchObject({ status: 'not_booked', dividend_booked: false })
    // What is left takes a verifikat, not another dividend.
    expect(profit(400, profitOmforing, dividend)).toMatchObject({ status: 'not_booked', dividend_booked: true, from_account: '2098' })
    expect(profit(400, profitOmforing, dividend, manual(['2098', 600, 0], ['2091', 0, 600])).status).toBe('booked')
    expect(profit(400, profitOmforing, profitCarriedForward)).toMatchObject({ status: 'not_booked', dividend_booked: false })
  })

  it.each<[string, Lines]>([
    ['from balanserat resultat', [['2091', 400, 0], ['2898', 0, 400]]],
    ['from fri överkursfond', [['2097', 400, 0], ['2898', 0, 400]]],
    ['settled against the loan from the owner', [['2091', 400, 0], ['2893', 0, 400]]],
    ['paid straight from the bank', [['2091', 400, 0], ['1930', 0, 400]]],
    ['paid in one transfer with a debt to the owner', [['2091', 400, 0], ['2893', 50, 0], ['1930', 0, 450]]],
  ])('reads a dividend %s as booked', (_name, lines) => {
    expect(profit(400, profitOmforing, profitCarriedForward, manual(...lines)).status).toBe('booked')
  })

  it.each(['2898', '2893', '1930'])('reads a dividend from årets resultat to %s, and the rest moved from there, as booked', (to) => {
    const dividend = manual(['2099', 400, 0], [to, 0, 400])
    expect(profit(400, dividend)).toMatchObject({ status: 'not_booked', from_account: '2099', dividend_booked: true })
    expect(profit(400, dividend, manual(['2099', 600, 0], ['2091', 0, 600])).status).toBe('booked')
  })

  it.each([12345, 12346])('reads a result of 12 345,67 booked as %d kr as booked: the decision is in whole kronor', (amount) => {
    const opening = { result: 12345.67, carry: 0 }
    const omforing = entry('result_appropriation', ['2099', 12345.67, 0], ['2098', 0, 12345.67])
    expect(read(opening, 0, [omforing, manual(['2098', amount, 0], ['2091', 0, amount])]).status).toBe('booked')
    expect(read(opening, 0, [manual(['2099', amount, 0], ['2091', 0, amount])]).status).toBe('booked')
    expect(read(opening, 0, [omforing, manual(['2098', amount - 2, 0], ['2091', 0, amount - 2])]).status).toBe('not_booked')
  })

  it.each<[string, Lines]>([
    ['a fondemission', [['2091', 400, 0], ['2081', 0, 400]]],
    ['a move to a bound fund', [['2091', 400, 0], ['2086', 0, 400]]],
    ['a tax booked against equity', [['2091', 400, 0], ['2510', 0, 400]]],
  ])('does not take %s for the dividend', (_name, lines) => {
    expect(profit(400, profitOmforing, profitCarriedForward, manual(...lines)).status).toBe('not_booked')
  })

  it('does not count a dividend that was undone by hand', () => {
    const decided = manual(['2091', 400, 0], ['2898', 0, 400])
    const undone = manual(['2898', 400, 0], ['2091', 0, 400])
    expect(profit(400, profitOmforing, profitCarriedForward, decided, undone).status).toBe('not_booked')
  })

  it('cannot tell a dividend booked before the stämma from another one', () => {
    const earlier = { ...manual(['2091', 400, 0], ['2898', 0, 400]), date: '2026-09-01' }
    expect(profit(400, profitOmforing, profitCarriedForward, earlier).status).toBeNull()
  })

  it('does not take a storno for a disposition', () => {
    // A reversed original is not posted any more, so only its storno is read.
    expect(loss(lossOmforing, entry('storno', ['2098', 0, 5400], ['2091', 5400, 0])).status).toBe('not_booked')
  })

  it('reads a correction behind a lock once: the original stays posted beside its storno', () => {
    const corrected = (wrong: FetchedCarryEntry, right: FetchedCarryEntry) => [
      wrong,
      { ...entry('storno', ...wrong.lines.map((l): Lines[number] => [l.account_number, Number(l.credit_amount), Number(l.debit_amount)])), reversesId: wrong.id },
      { ...right, sourceType: 'correction' },
    ]
    expect(profit(0, profitOmforing, ...corrected(manual(['2098', 900, 0], ['2091', 0, 900]), profitCarriedForward)).status).toBe('booked')
    const dividendOf = (amount: number) => manual(['2091', amount, 0], ['2898', 0, amount])
    expect(profit(400, profitOmforing, profitCarriedForward, ...corrected(dividendOf(300), dividendOf(200))).status).toBe('not_booked')
  })

  it('leaves an older result on the carry out of this decision', () => {
    const opening = { result: -5400, carry: -2500.5 }
    expect(read(opening, 0, [lossOmforing]).status).toBe('not_booked')
    expect(read(opening, 0, [lossOmforing, lossCarriedForward]).status).toBe('booked')
  })

  it('wants the carry emptied when the result came in on it', () => {
    const opening = { result: 0, carry: 1000 }
    expect(read(opening, 0, []).status).toBe('not_booked')
    expect(read(opening, 0, [profitCarriedForward]).status).toBe('booked')
  })

  it('says nothing once the result is moved when the stämma decided otherwise: the dividend is not known', () => {
    expect(profit(null, profitOmforing)).toMatchObject({ status: 'not_booked', dividend_booked: false })
    expect(profit(null, profitOmforing, manual(['2098', 400, 0], ['2898', 0, 400]))).toMatchObject({ status: 'not_booked', dividend_booked: true })
    expect(profit(null, profitOmforing, profitCarriedForward).status).toBeNull()
  })

  it('leaves the closing of the year after out', () => {
    // A loss that year: counted, it would look like last year's profit moved off the account.
    const closing = entry('year_end', ['2099', 1000, 0], ['2091', 0, 1000])
    expect(profit(0, closing).status).toBe('not_booked')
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
    is_closed: false,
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
    entry_date: '2026-12-30',
    reverses_id: null,
  })
  const line = (journal_entry_id: string, account_number: string, debit_amount: number, credit_amount: number): Row => ({
    id: `${journal_entry_id}-${account_number}`,
    journal_entry_id,
    account_number,
    debit_amount,
    credit_amount,
  })

  function read(options: { narrative?: Row | null; entityType?: string; periods?: Row[]; decision?: boolean; lines?: Row[] } = {}) {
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
        ...(options.lines ? [posted('dividend', 'manual', 3)] : []),
      ],
      journal_entry_lines: [
        line('ib', '2091', 7000, 0),
        line('ib', '2099', 5400, 0),
        line('omforing', '2098', 5400, 0),
        line('omforing', '2099', 0, 5400),
        line('decision', '2091', 5400, 0),
        line('decision', '2098', 0, 5400),
        ...(options.lines ?? []),
      ],
    })
    return agmDecisionBooking(supabase as never, COMPANY, 'year')
  }

  it('reads the decision from the books of the year after', async () => {
    expect(await read()).toEqual({ status: 'booked', from_account: '2098', retained_account: '2091', dividend_booked: true })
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

  it('is not known when the year after is closed without it: it can only be booked later', async () => {
    const periods = [YEAR, { ...NEXT, is_closed: true }]
    expect((await read({ periods, decision: false }))?.status).toBeNull()
    expect((await read({ periods }))?.status).toBe('booked')
  })

  it('reads where a dividend went from the whole verifikat', async () => {
    const dividend = [line('dividend', '2091', 500, 0), line('dividend', '1930', 0, 500)]
    expect((await read({ narrative: { proposed_dividend: 500 }, lines: dividend }))?.status).toBe('booked')
  })
})
