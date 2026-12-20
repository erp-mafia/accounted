/**
 * Dividends decided on 2898 that the register does not have and that were
 * unpaid when an inkomstår ended (dividendsUnpaidAtYearEnd), over the rows of
 * one company. KU31 and K10 count what the register has and wait for payouts,
 * so nothing else says that such a dividend is missing from them. A false one
 * is as bad: it would be reported twice.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'

let today = '2027-02-10'
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => today,
}))

const { dividendsUnpaidAtYearEnd, unpaidDividendsSv } = await import('../dividends')

const COMPANY = 'company-1'
const YEAR = 2026

type Line = [account: string, debit: number, credit: number]
interface Entry { id: string; day: string; lines: Line[]; source_type?: string; status?: string; corrects?: string; reverses?: string }
const entry = (id: string, day: string, lines: Line[], over: Partial<Entry> = {}): Entry => ({ id, day, lines, ...over })
const decided = (id: string, day: string, amount: number, over: Partial<Entry> = {}) => entry(id, day, [['2098', amount, 0], ['2898', 0, amount]], over)
const paid = (id: string, day: string, amount: number, over: Partial<Entry> = {}) => entry(id, day, [['2898', amount, 0], ['1930', 0, amount]], over)
const back = (id: string, day: string, amount: number) => entry(id, day, [['1930', amount, 0], ['2898', 0, amount]])
const takenBack = (id: string, day: string, amount: number, over: Partial<Entry> = {}) => entry(id, day, [['2898', amount, 0], ['2098', 0, amount]], over)
const opening = (day: string, amount: number) => entry('ib', day, [['2091', amount, 0], ['2898', 0, amount]], { source_type: 'opening_balance' })
/** A verifikat taken back by a storno dated `day`: one behind a lock, as one of a year before, stays posted (correctEntry). */
const reversedOn = (original: Entry, day: string, locked = day.slice(0, 4) > original.day.slice(0, 4)): Entry[] => [
  { ...original, status: locked ? 'posted' : 'reversed' },
  entry(`${original.id} storno`, day, original.lines.map(([account, debit, credit]): Line => [account, credit, debit]), { source_type: 'storno', reverses: original.id }),
]
/** The same, and what it was replaced with. */
const correctedTo = (original: Entry, replacement: Entry, locked?: boolean): Entry[] => [...reversedOn(original, replacement.day, locked), { ...replacement, source_type: 'correction', corrects: original.id }]
const correctedDecision = (original: Entry, day: string, amount: number, locked?: boolean): Entry[] => correctedTo(original, decided(`${original.id} corrected`, day, amount), locked)

interface Registered { day: string; drawn?: string; total: number; status?: 'decided' | 'booked' | 'paid' | 'cancelled'; decision?: string; payout?: string; origin?: 'ledger' }

/** What is unpaid when the year ends, as "amount: verifikat, verifikat", with each verifikat by its id. */
async function unpaid(entries: Entry[], register: Registered[] = [], year = YEAR): Promise<string | null> {
  const dividends = register.map((d, i) => ({
    id: `d${i}`, company_id: COMPANY, origin: d.origin ?? ('register' as const), status: d.status ?? (d.payout ? ('paid' as const) : ('booked' as const)),
    decided_on: d.day, payment_date: d.drawn ?? d.day, total_amount: d.total, decision_entry_id: d.decision ?? null, payout_entry_id: d.payout ?? null,
  }))
  const { supabase } = createRowsMockSupabase({
    journal_entries: entries.map((e, i) => ({
      id: e.id, company_id: COMPANY, entry_date: e.day, status: e.status ?? 'posted', source_type: e.source_type ?? 'manual', voucher_series: 'A', voucher_number: i + 1, description: e.id,
      correction_of_id: e.corrects ?? null, reverses_id: e.reverses ?? null, source_id: null,
    })),
    journal_entry_lines: entries.flatMap((e) => e.lines.map(([account_number, debit_amount, credit_amount], j) => ({ id: `${e.id}-${j}`, journal_entry_id: e.id, account_number, debit_amount, credit_amount }))),
    dividends,
  })
  const found = await dividendsUnpaidAtYearEnd(supabase as never, COMPANY, year, dividends)
  return found && `${found.amount}: ${found.decisions.map((d) => entries[Number(d.voucher.slice(1)) - 1]!.id).join(', ')}`
}

const FIRST = [decided('decision', '2026-03-01', 100_000), paid('paid', '2026-03-10', 100_000)]
const FIRST_REGISTERED: Registered = { day: '2026-03-01', total: 100_000, decision: 'decision', payout: 'paid' }
const ledgerRecord = (day: string, total: number, payout: string, over: Partial<Registered> = {}): Registered => ({ day, total, payout, origin: 'ledger', ...over })

beforeEach(() => {
  today = '2027-02-10'
})

describe('a dividend decided by hand on 2898 and unpaid when the year ended', () => {
  it.each<{ when: string; ledger: Entry[]; register?: Registered[]; says: string }>([
    { when: 'beside one recorded and paid', ledger: [...FIRST, decided('hand', '2026-12-10', 60_000)], register: [FIRST_REGISTERED], says: '60000: hand' },
    { when: 'alone, with an empty register', ledger: [decided('hand', '2026-12-10', 60_000)], says: '60000: hand' },
    { when: 'paid in January and its recipients not entered', ledger: [decided('hand', '2026-12-10', 60_000), paid('january', '2027-01-10', 60_000)], says: '60000: hand' },
    { when: 'paid in January, with the recipients entered as decided then: no dividend of the year has it', ledger: [decided('hand', '2026-12-10', 60_000), paid('january', '2027-01-10', 60_000)], register: [ledgerRecord('2027-01-10', 60_000, 'january')], says: '60000: hand' },
    { when: 'paid in part, that part entered from the ledger', ledger: [decided('hand', '2026-05-10', 100_000), paid('part', '2026-05-20', 60_000)], register: [ledgerRecord('2026-05-10', 60_000, 'part')], says: '40000: hand' },
    { when: 'paid in January in two parts, one of them entered', ledger: [decided('hand', '2026-12-10', 60_000), paid('a', '2027-01-10', 40_000), paid('b', '2027-01-11', 20_000)], register: [ledgerRecord('2026-12-10', 40_000, 'a')], says: '20000: hand' },
    { when: 'two of them, the later one paid in January and entered', ledger: [decided('first', '2026-06-01', 50_000), decided('second', '2026-12-10', 40_000), paid('january', '2027-01-10', 40_000)], register: [ledgerRecord('2026-12-10', 40_000, 'january')], says: '50000: first' },
    { when: 'two of them, both unpaid', ledger: [decided('first', '2026-06-01', 50_000), decided('second', '2026-12-10', 40_000)], says: '90000: first, second' },
    { when: 'the second, when the first was paid after it was decided', ledger: [decided('first', '2026-06-01', 50_000), decided('second', '2026-12-10', 40_000), paid('paid', '2026-12-20', 50_000)], register: [ledgerRecord('2026-06-01', 50_000, 'paid', { decision: 'first' })], says: '40000: second' },
    { when: 'the second, when the first was taken back by hand after it was decided', ledger: [decided('first', '2026-06-01', 50_000), decided('second', '2026-12-10', 40_000), takenBack('undone', '2026-12-20', 50_000)], says: '40000: second' },
    { when: 'one of two of the same amount: the ledger does not say which, so both are named', ledger: [decided('first', '2026-06-01', 50_000), decided('second', '2026-09-01', 50_000), paid('paid', '2026-12-20', 50_000)], says: '50000: first, second' },
    { when: 'a dividend of the year before was paid after it was decided', ledger: [decided('last year', '2025-12-10', 50_000), decided('hand', '2026-06-01', 40_000), paid('paid', '2026-07-01', 50_000)], register: [ledgerRecord('2025-12-10', 50_000, 'paid', { decision: 'last year' })], says: '40000: hand' },
    { when: 'one of the same amount was paid in January the year before, entered as decided then', ledger: [decided('last year', '2025-12-10', 60_000), paid('january', '2026-01-10', 60_000), decided('hand', '2026-12-10', 60_000)], register: [ledgerRecord('2026-01-10', 60_000, 'january')], says: '60000: hand' },
    { when: 'one of 2024 was paid in January after the year and entered', ledger: [decided('old', '2024-06-01', 50_000), decided('hand', '2026-12-10', 40_000), paid('january', '2027-01-10', 50_000)], register: [ledgerRecord('2024-06-01', 50_000, 'january', { decision: 'old' })], says: '40000: hand' },
    { when: 'its payout in the year came back and nobody entered it', ledger: [decided('hand', '2026-05-01', 20_000), paid('V77', '2026-05-10', 20_000), back('V110', '2026-05-12', 20_000)], says: '20000: hand' },
    { when: 'the payout entered in January was decided then: it is another dividend', ledger: [decided('hand', '2026-12-10', 60_000), decided('new', '2027-01-05', 60_000), paid('january', '2027-01-10', 60_000)], register: [ledgerRecord('2027-01-05', 60_000, 'january')], says: '60000: hand' },
    { when: 'the one of the same amount in the register is cancelled', ledger: [decided('hand', '2026-12-10', 60_000)], register: [{ day: '2026-12-10', total: 60_000, status: 'cancelled' }], says: '60000: hand' },
    { when: 'written into the verifikat of one in the register, which has its own amount of it', ledger: [decided('decision', '2026-03-01', 108_000), paid('paid', '2026-03-10', 100_000)], register: [FIRST_REGISTERED], says: '8000: decision' },
    { when: 'the same, with the one in the register unpaid too', ledger: [decided('decision', '2026-03-01', 108_000)], register: [{ day: '2026-03-01', total: 100_000, decision: 'decision' }], says: '8000: decision' },
    { when: 'another of the same amount was paid, and that payout corrected by a rättelse', ledger: [decided('first', '2026-05-01', 60_000), ...correctedTo(paid('paid', '2026-05-10', 60_000), entry('paid corrected', '2026-05-10', [['2898', 60_000, 0], ['1940', 0, 60_000]])), decided('hand', '2026-12-10', 60_000)], register: [ledgerRecord('2026-05-01', 60_000, 'paid')], says: '60000: hand' },
    { when: 'one in the register was lowered by a rättelse', ledger: [...correctedDecision(decided('decision', '2026-03-01', 100_000), '2026-03-01', 80_000), decided('hand', '2026-12-10', 20_000)], register: [{ day: '2026-03-01', total: 100_000, decision: 'decision' }], says: '20000: hand' },
    { when: 'the decision of one in the register was reversed and the register still has it', ledger: [...reversedOn(decided('decision', '2026-03-01', 60_000), '2026-03-05'), decided('hand', '2026-12-10', 40_000)], register: [{ day: '2026-03-01', total: 60_000, decision: 'decision' }], says: '40000: hand' },
    { when: 'the payout of another was booked before its decision', ledger: [paid('paid', '2026-05-10', 60_000), decided('late', '2026-05-31', 60_000), decided('hand', '2026-12-10', 40_000)], register: [ledgerRecord('2026-05-10', 60_000, 'paid', { decision: 'late' })], says: '40000: hand' },
    { when: 'the same, and the record names no decision', ledger: [paid('paid', '2026-05-10', 60_000), decided('late', '2026-05-31', 60_000), decided('hand', '2026-12-10', 40_000)], register: [ledgerRecord('2026-05-10', 60_000, 'paid')], says: '40000: hand' },
    { when: 'another dividend was paid straight from eget kapital and entered', ledger: [entry('straight', '2026-05-10', [['2091', 100_000, 0], ['1930', 0, 100_000]]), decided('hand', '2026-12-10', 60_000)], register: [ledgerRecord('2026-05-10', 100_000, 'straight')], says: '60000: hand' },
    { when: 'one of the year before was paid in the year and entered as decided then', ledger: [decided('last year', '2025-12-10', 50_000), decided('hand', '2026-12-10', 40_000), paid('paid', '2026-12-20', 50_000)], register: [ledgerRecord('2026-12-20', 50_000, 'paid')], says: '40000: hand' },
    { when: 'one decided the year before could be drawn in the year and was paid in January: that one had its own debt', ledger: [decided('last year', '2025-12-10', 50_000), decided('hand', '2026-06-01', 50_000), paid('january', '2027-01-10', 50_000)], register: [ledgerRecord('2025-12-10', 50_000, 'january', { drawn: '2026-01-15' })], says: '50000: hand' },
    { when: 'the same, paid in the year', ledger: [decided('last year', '2025-12-10', 50_000), decided('hand', '2026-06-01', 50_000), paid('paid', '2026-07-10', 50_000)], register: [ledgerRecord('2025-12-10', 50_000, 'paid', { drawn: '2026-01-15' })], says: '50000: hand' },
    { when: 'one of the same amount in the register was decided the year before and drawn in the year', ledger: [decided('decision', '2025-12-10', 60_000), paid('paid', '2026-01-15', 60_000), decided('hand', '2026-12-10', 60_000)], register: [{ day: '2025-12-10', drawn: '2026-01-15', total: 60_000, decision: 'decision', payout: 'paid' }], says: '60000: hand' },
    { when: 'the same, with the one in the register unpaid', ledger: [decided('decision', '2025-12-10', 60_000), decided('hand', '2026-12-10', 60_000)], register: [{ day: '2025-12-10', drawn: '2026-01-15', total: 60_000, decision: 'decision' }], says: '60000: hand' },
    { when: 'one decided the year before was paid in two transfers of its amount and entered as drawn in the year', ledger: [decided('last year', '2025-12-10', 100_000), decided('hand', '2026-03-01', 50_000), paid('a', '2026-03-10', 50_000), paid('b', '2026-03-10', 50_000)], register: ['a', 'b'].map((id) => ledgerRecord('2025-12-10', 50_000, id, { drawn: '2026-03-10' })), says: '50000: hand' },
    { when: 'the same, paid in January after the year', ledger: [decided('last year', '2025-12-10', 100_000), decided('hand', '2026-03-01', 50_000), paid('a', '2027-01-10', 50_000), paid('b', '2027-01-10', 50_000)], register: ['a', 'b'].map((id) => ledgerRecord('2025-12-10', 50_000, id, { drawn: '2026-03-10' })), says: '50000: hand' },
    { when: 'the books begin with a debt that was paid in the year and entered', ledger: [opening('2026-01-01', 50_000), paid('paid', '2026-02-01', 50_000), decided('hand', '2026-12-10', 40_000)], register: [ledgerRecord('2026-02-01', 50_000, 'paid')], says: '40000: hand' },
    { when: 'a payout with no debt in the books was entered for the year before', ledger: [paid('paid', '2026-02-01', 50_000), decided('hand', '2026-12-10', 60_000)], register: [ledgerRecord('2025-12-01', 50_000, 'paid')], says: '60000: hand' },
    { when: 'the same, entered as drawn in the year', ledger: [paid('paid', '2026-02-01', 50_000), decided('hand', '2026-12-10', 60_000)], register: [ledgerRecord('2025-12-10', 50_000, 'paid', { drawn: '2026-01-15' })], says: '60000: hand' },
    { when: 'it was corrected behind a lock in the year', ledger: correctedDecision(decided('hand', '2026-05-01', 60_000), '2026-07-01', 50_000, true), says: '50000: hand' },
    { when: 'one in the register was corrected to more behind a lock in the year', ledger: correctedDecision(decided('decision', '2026-03-01', 100_000), '2026-07-01', 120_000, true), register: [{ day: '2026-03-01', total: 100_000, decision: 'decision' }], says: '20000: decision' },
    { when: 'one in the register was corrected to more after the year', ledger: correctedDecision(decided('decision', '2026-03-01', 100_000), '2027-02-01', 120_000), register: [{ day: '2026-03-01', total: 100_000, decision: 'decision' }], says: '20000: decision' },
    { when: 'one in the register was paid and corrected to more behind a lock in the year', ledger: [...correctedDecision(decided('decision', '2026-03-01', 100_000), '2026-07-01', 120_000, true), paid('paid', '2026-03-10', 100_000)], register: [FIRST_REGISTERED], says: '20000: decision' },
    { when: 'one in the register was paid in the year and corrected to more after it', ledger: [...correctedDecision(decided('decision', '2026-03-01', 100_000), '2027-02-01', 120_000), paid('paid', '2026-03-10', 100_000)], register: [FIRST_REGISTERED], says: '20000: decision' },
    { when: 'one paid and entered was corrected to more after the year', ledger: [...correctedDecision(decided('hand', '2026-03-01', 100_000), '2027-02-01', 120_000), paid('paid', '2026-03-10', 100_000)], register: [ledgerRecord('2026-03-01', 100_000, 'paid')], says: '20000: hand' },
    { when: 'its debt was moved to another account at year end and it was corrected to more after it', ledger: [...correctedDecision(decided('hand', '2026-12-10', 60_000), '2027-02-01', 80_000), entry('moved', '2026-12-31', [['2898', 60_000, 0], ['2893', 0, 60_000]], { source_type: 'year_end' })], says: '20000: hand' },
    { when: 'one in the register was corrected to more in the year', ledger: correctedDecision(decided('decision', '2026-03-01', 100_000), '2026-03-05', 120_000), register: [{ day: '2026-03-01', total: 100_000, decision: 'decision' }], says: '20000: decision corrected' },
    { when: 'it was corrected twice after the year', ledger: [...correctedDecision(decided('hand', '2026-12-10', 60_000), '2027-02-01', 50_000).map((e) => (e.source_type === 'correction' ? { ...e, status: 'reversed' } : e)), takenBack('storno 2', '2027-02-02', 50_000, { source_type: 'storno', reverses: 'hand corrected' }), decided('again', '2027-02-02', 55_000, { source_type: 'correction', corrects: 'hand corrected' })], says: '55000: hand' },
    { when: 'it was corrected to more after the year', ledger: correctedDecision(decided('hand', '2026-12-10', 60_000), '2027-02-01', 80_000), says: '80000: hand' },
    { when: 'it was corrected to less after the year', ledger: correctedDecision(decided('hand', '2026-12-10', 60_000), '2027-02-01', 50_000), says: '50000: hand' },
    { when: 'a payout of the year before was corrected in the year', ledger: [decided('last year', '2025-05-01', 40_000), ...correctedTo(paid('paid', '2025-05-10', 40_000), paid('paid corrected', '2026-02-01', 40_000)), decided('hand', '2026-12-10', 40_000)], says: '40000: hand' },
    { when: 'one in the register was paid with a transfer to each holder', ledger: [decided('decision', '2026-03-01', 100_000), paid('anna', '2026-03-10', 50_000), paid('bo', '2026-03-10', 50_000), decided('hand', '2026-03-05', 50_000)], register: [{ day: '2026-03-01', total: 100_000, decision: 'decision' }], says: '50000: hand' },
  ])('is named with its verifikat: $when', async ({ ledger, register, says }) => {
    expect(await unpaid(ledger, register)).toBe(says)
  })

  it.each<{ when: string; ledger: Entry[]; register?: Registered[] }>([
    { when: 'nothing is booked on 2898', ledger: [] },
    { when: 'every dividend is in the register', ledger: FIRST, register: [FIRST_REGISTERED] },
    { when: 'the one unpaid is in the register, which KU31 and K10 count', ledger: [decided('decision', '2026-12-10', 100_000)], register: [{ day: '2026-12-10', total: 100_000, decision: 'decision' }] },
    { when: 'it is only decided in the register, which KU31 and K10 wait for', ledger: [decided('hand', '2026-12-10', 60_000)], register: [{ day: '2026-12-10', total: 60_000, status: 'decided' }] },
    { when: 'it was paid in the year: its payout is what is asked about', ledger: [decided('hand', '2026-05-01', 60_000), paid('paid', '2026-05-10', 60_000)] },
    { when: 'it was decided and paid in one verifikat', ledger: [entry('both', '2026-05-01', [['2098', 60_000, 0], ['2898', 0, 60_000], ['2898', 60_000, 0], ['1930', 0, 60_000]])] },
    { when: 'it was paid in January and its recipients entered', ledger: [decided('hand', '2026-12-10', 60_000), paid('january', '2027-01-10', 60_000)], register: [ledgerRecord('2026-12-10', 60_000, 'january')] },
    { when: 'it was paid in January with rounded transfers, all entered', ledger: [decided('hand', '2026-12-10', 100_000), ...['a', 'b', 'c'].map((id) => paid(id, '2027-01-10', 33_333))], register: ['a', 'b', 'c'].map((id) => ledgerRecord('2026-12-10', 33_333, id)) },
    { when: 'it was decided the year before, could be drawn in the year, and was paid in January and entered so', ledger: [decided('hand', '2026-02-01', 60_000), paid('january', '2027-01-10', 60_000)], register: [ledgerRecord('2025-12-20', 60_000, 'january', { drawn: '2026-02-01' })] },
    { when: 'the same, paid in the year', ledger: [decided('hand', '2026-02-01', 60_000), paid('paid', '2026-02-10', 60_000)], register: [ledgerRecord('2025-12-20', 60_000, 'paid', { drawn: '2026-02-01' })] },
    { when: 'the same, beside a smaller unpaid one of the year before', ledger: [decided('last year', '2025-05-10', 20_000), decided('hand', '2026-02-01', 60_000), paid('january', '2027-01-10', 60_000)], register: [ledgerRecord('2025-12-20', 60_000, 'january', { drawn: '2026-02-01' })] },
    { when: 'it was corrected to more behind a lock in the year and the debt moved to another account at year end', ledger: [...correctedDecision(decided('hand', '2026-05-01', 60_000), '2026-07-01', 80_000, true), entry('moved', '2026-12-31', [['2898', 80_000, 0], ['2893', 0, 80_000]], { source_type: 'year_end' })] },
    { when: 'it was booked after the decision day the recipients were entered with', ledger: [decided('hand', '2026-12-15', 60_000), paid('january', '2027-01-10', 60_000)], register: [ledgerRecord('2026-12-10', 60_000, 'january')] },
    { when: 'its payout came back and the recipients are entered on it', ledger: [decided('hand', '2026-05-01', 20_000), paid('V77', '2026-05-10', 20_000), back('V110', '2026-05-12', 20_000)], register: [ledgerRecord('2026-05-01', 20_000, 'V77')] },
    { when: 'part of the payout of one in the register came back', ledger: [...FIRST, back('bounced', '2026-03-12', 40_000)], register: [FIRST_REGISTERED] },
    { when: 'that part was sent again in January', ledger: [...FIRST, back('bounced', '2026-03-12', 40_000), paid('again', '2027-01-05', 40_000)], register: [FIRST_REGISTERED] },
    { when: 'part of a payout entered from the ledger came back', ledger: [...FIRST, back('bounced', '2026-03-12', 40_000)], register: [ledgerRecord('2026-03-01', 100_000, 'paid')] },
    { when: 'the payout came back less a fee', ledger: [...FIRST, entry('bounced', '2026-03-12', [['1930', 99_950, 0], ['6570', 50, 0], ['2898', 0, 100_000]])], register: [FIRST_REGISTERED] },
    { when: 'another debt to the owners was moved to 2898', ledger: [entry('loan', '2026-05-01', [['2893', 30_000, 0], ['2898', 0, 30_000]])] },
    { when: 'share capital or a contribution is repaid through 2898', ledger: [entry('capital', '2026-05-01', [['2081', 30_000, 0], ['2898', 0, 30_000]]), entry('contribution', '2026-05-01', [['2093', 20_000, 0], ['2898', 0, 20_000]])] },
    { when: 'its payout was booked before it', ledger: [paid('paid', '2026-05-10', 60_000), decided('late', '2026-05-31', 60_000)], register: [ledgerRecord('2026-05-10', 60_000, 'paid')] },
    { when: 'its payout was booked the year before, and one in the register is unpaid', ledger: [paid('paid', '2025-12-20', 60_000), decided('late', '2026-01-05', 60_000), decided('decision', '2026-03-01', 100_000)], register: [ledgerRecord('2025-12-20', 60_000, 'paid'), { day: '2026-03-01', total: 100_000, decision: 'decision' }] },
    { when: 'its payout was booked the year before', ledger: [paid('paid', '2025-12-20', 60_000), decided('late', '2026-01-05', 60_000)], register: [ledgerRecord('2025-12-20', 60_000, 'paid')] },
    { when: 'its payout was booked before it, and one in the register is unpaid', ledger: [decided('decision', '2026-03-01', 100_000), paid('paid', '2026-05-10', 60_000), decided('late', '2026-05-31', 60_000)], register: [{ day: '2026-03-01', total: 100_000, decision: 'decision' }, ledgerRecord('2026-05-10', 60_000, 'paid')] },
    { when: 'its payout was booked before it, and one of the year before in the register is unpaid', ledger: [decided('decision', '2025-03-01', 100_000), paid('paid', '2026-05-10', 60_000), decided('late', '2026-05-31', 60_000)], register: [{ day: '2025-03-01', total: 100_000, decision: 'decision' }, ledgerRecord('2026-05-10', 60_000, 'paid')] },
    { when: 'its payout was booked before it, and one of the year before in the register was paid in the year', ledger: [decided('decision', '2025-12-01', 100_000), paid('own', '2026-01-10', 100_000), paid('paid', '2026-05-10', 60_000), decided('late', '2026-05-31', 60_000), decided('unpaid', '2026-12-01', 30_000)], register: [{ day: '2025-12-01', total: 100_000, decision: 'decision', payout: 'own' }, ledgerRecord('2026-05-10', 60_000, 'paid'), { day: '2026-12-01', total: 30_000, decision: 'unpaid' }] },
    { when: 'it was paid straight from eget kapital after all, and entered', ledger: [decided('hand', '2026-12-10', 60_000), entry('straight', '2027-01-10', [['2091', 60_000, 0], ['1930', 0, 60_000]])], register: [ledgerRecord('2026-12-10', 60_000, 'straight')] },
    { when: 'it was corrected behind a lock in the year, paid and entered, and one in the register is unpaid', ledger: [decided('decision', '2026-03-01', 100_000), ...correctedDecision(decided('hand', '2026-05-01', 60_000), '2026-07-01', 60_000, true), paid('paid', '2026-07-10', 60_000)], register: [{ day: '2026-03-01', total: 100_000, decision: 'decision' }, ledgerRecord('2026-05-01', 60_000, 'paid')] },
    { when: 'it was reversed behind a lock in the year, and one in the register is unpaid', ledger: [decided('decision', '2026-03-01', 100_000), ...reversedOn(decided('hand', '2026-05-01', 60_000), '2026-07-01', true)], register: [{ day: '2026-03-01', total: 100_000, decision: 'decision' }] },
    { when: 'it was paid in January and entered, beside an unpaid one of the same amount of the year before', ledger: [decided('last year', '2025-12-10', 60_000), decided('hand', '2026-12-10', 60_000), paid('january', '2027-01-10', 60_000)], register: [ledgerRecord('2026-12-10', 60_000, 'january')] },
    { when: 'it was paid in the year and entered, beside an unpaid one of the same amount of the year before', ledger: [decided('last year', '2025-12-10', 60_000), decided('hand', '2026-02-01', 60_000), paid('paid', '2026-02-10', 60_000)], register: [ledgerRecord('2026-02-01', 60_000, 'paid')] },
    { when: 'it was paid to each of two holders and entered, beside an unpaid one of the year before', ledger: [decided('last year', '2025-12-10', 50_000), decided('hand', '2026-12-10', 60_000), paid('a', '2027-01-10', 30_000), paid('b', '2027-01-10', 30_000)], register: [ledgerRecord('2026-12-10', 30_000, 'a'), ledgerRecord('2026-12-10', 30_000, 'b')] },
    { when: 'it was paid to each of two holders the day it was decided and entered, beside the debt the books begin with', ledger: [opening('2026-01-01', 50_000), decided('hand', '2026-05-01', 60_000), paid('a', '2026-05-01', 30_000), paid('b', '2026-05-01', 30_000)], register: [ledgerRecord('2026-05-01', 30_000, 'a'), ledgerRecord('2026-05-01', 30_000, 'b')] },
    { when: 'the debt was moved to another account at year end', ledger: [decided('hand', '2026-12-10', 60_000), entry('moved', '2026-12-31', [['2898', 60_000, 0], ['2893', 0, 60_000]], { source_type: 'year_end' })] },
    { when: 'it is one in the register, reversed and booked again by hand', ledger: [...reversedOn(decided('decision', '2026-03-01', 60_000), '2026-03-05'), decided('again', '2026-03-05', 60_000)], register: [{ day: '2026-03-01', total: 60_000, decision: 'decision' }] },
    { when: 'it was reversed after the year', ledger: reversedOn(decided('hand', '2026-12-10', 60_000), '2027-02-01') },
    { when: 'the one in the register was paid in the year and corrected to more after it, and the rest is paid and entered', ledger: [...correctedDecision(decided('decision', '2026-03-01', 100_000), '2027-02-01', 120_000), paid('paid', '2026-03-10', 100_000), paid('rest', '2027-02-05', 20_000)], register: [FIRST_REGISTERED, ledgerRecord('2026-03-01', 20_000, 'rest')] },
    { when: 'it was corrected to less after the year, paid and entered', ledger: [...correctedDecision(decided('hand', '2026-12-10', 60_000), '2027-02-01', 50_000), paid('paid', '2027-02-05', 50_000)], register: [ledgerRecord('2026-12-10', 50_000, 'paid')] },
    { when: 'it is the rättelse of one of the year before, which that year names', ledger: correctedDecision(decided('hand', '2025-12-10', 60_000), '2026-02-01', 60_000) },
    { when: 'its payout in January was corrected by a rättelse', ledger: [decided('hand', '2026-12-10', 60_000), ...correctedTo(paid('january', '2027-01-10', 60_000), entry('january corrected', '2027-01-10', [['2898', 60_000, 0], ['1940', 0, 60_000]]))], register: [ledgerRecord('2026-12-10', 60_000, 'january')] },
    { when: 'it was taken back by hand', ledger: [decided('hand', '2026-05-01', 60_000), takenBack('undone', '2026-06-01', 60_000)] },
    { when: 'it was reversed here', ledger: reversedOn(decided('hand', '2026-05-01', 60_000), '2026-05-01') },
    { when: 'the decision of one in the register was corrected by a rättelse', ledger: correctedDecision(decided('decision', '2026-03-01', 100_000), '2026-03-01', 100_000), register: [{ day: '2026-03-01', total: 100_000, decision: 'decision' }] },
    {
      when: 'the decision of one in the register was corrected twice',
      ledger: [
        ...correctedDecision(decided('decision', '2026-03-01', 100_000), '2026-03-01', 90_000).map((e) => (e.source_type === 'correction' ? { ...e, status: 'reversed' } : e)),
        decided('again', '2026-03-01', 100_000, { source_type: 'correction', corrects: 'decision corrected' }),
      ],
      register: [{ day: '2026-03-01', total: 100_000, decision: 'decision' }],
    },
    { when: 'one of the year before in the register was corrected in the year and paid', ledger: [...correctedDecision(decided('decision', '2025-12-10', 100_000), '2026-02-01', 100_000), paid('paid', '2026-02-10', 100_000)], register: [{ day: '2025-12-10', total: 100_000, decision: 'decision', payout: 'paid' }] },
    { when: 'the payout its recipients are entered on was corrected by a rättelse', ledger: [decided('hand', '2026-05-01', 60_000), ...correctedTo(paid('paid', '2026-05-10', 60_000), entry('paid corrected', '2026-05-10', [['2898', 60_000, 0], ['1940', 0, 60_000]]))], register: [ledgerRecord('2026-05-01', 60_000, 'paid')] },
    { when: 'what is left is the rounding of its transfers', ledger: [decided('hand', '2026-05-01', 100_000), ...['a', 'b', 'c'].map((id) => paid(id, '2026-05-10', 33_333))] },
    { when: 'it is the debt the books begin with: they do not say of which year', ledger: [opening('2026-01-01', 60_000)] },
    { when: 'it was decided the year before: that year names it', ledger: [decided('hand', '2025-12-10', 60_000)] },
    { when: 'it was decided the year after', ledger: [decided('hand', '2027-01-10', 60_000)] },
  ])('nothing is named when $when', async ({ ledger, register }) => {
    expect(await unpaid(ledger, register)).toBeNull()
  })

  it('is not asked about until the year has ended: it can still be paid in it', async () => {
    const ledger = [decided('hand', '2026-06-01', 60_000)]
    today = '2026-12-31'
    expect(await unpaid(ledger)).toBeNull()
    today = '2027-01-01'
    expect(await unpaid(ledger)).toBe('60000: hand')
  })

  it('belongs to the year it was decided in, also when the next year begins with the debt', async () => {
    const ledger = [decided('hand', '2025-12-10', 60_000), opening('2026-01-01', 60_000)]
    expect(await unpaid(ledger, [], 2025)).toBe('60000: hand')
    expect(await unpaid(ledger, [], 2026)).toBeNull()
  })

  it('is named beside one in the register that was corrected the year after', async () => {
    const ledger = [decided('hand', '2025-06-01', 40_000), ...correctedDecision(decided('decision', '2025-12-10', 100_000), '2026-02-01', 100_000)]
    expect(await unpaid(ledger, [{ day: '2025-12-10', total: 100_000, decision: 'decision' }], 2025)).toBe('40000: hand')
  })

  it('is said with its amount, its verifikat, when it is income and both ways on', () => {
    expect(unpaidDividendsSv(2026, { amount: 60_000, decisions: [{ voucher: 'A3', decided_on: '2026-12-10' }] }, 'filen')).toBe(
      '60 000 kr av utdelningen som bokfördes som beslutad i verifikat A3 (2026-12-10) var inte utbetalt när 2026 tog slut. Det hör inte till någon utdelning som registret har för 2026, så det är inte med i filen. Kunde pengarna tas ut redan 2026 är de inkomst det året, även om de betalas ut senare. Ange då vem som fick dem under Bolaget, Kapital, på utbetalningen, med dagen utdelningen beslutades och en betalningsdag 2026. Är de redan inlagda med senare dagar, avbryt den utdelningen först. Är de inte utbetalda än, räkna med dem för hand i det som lämnas till Skatteverket.',
    )
    expect(unpaidDividendsSv(2026, { amount: 50_000, decisions: [{ voucher: 'A1', decided_on: '2026-06-01' }, { voucher: 'A2', decided_on: '2026-09-01' }] }, 'K10-underlaget')).toContain(
      '50 000 kr av utdelningarna som bokfördes som beslutade i verifikat A1 (2026-06-01), A2 (2026-09-01) var inte utbetalt',
    )
  })
})
