import { describe, it, expect, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { enqueueLedger, ledgerWindows, type Enqueue, type LedgerEntry as E, type LedgerMock } from './ledger-read-fixture'
import { findGroupMatchCandidates, matchSkattekontoToEntry } from '../lib/skattekonto-match'

// The company's skattekonto account (lib/skatteverket/skattekonto-account.ts):
// 1630 here, what every company resolved to before the setting existed.
// The company runs its skattekonto in the books (the default): the choice is
// read through its own module, tested in lib/skatteverket/__tests__.
vi.mock('@/lib/company/skattekonto-in-books', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/skattekonto-in-books')>()),
  readSkattekontoInBooks: async () => true,
  readSkattekontoInBooksOrDefault: async () => true,
  assertSkattekontoInBooks: async () => {},
}))
vi.mock('@/lib/skatteverket/skattekonto-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skatteverket/skattekonto-account')>()),
  resolveSkattekontoAccount: vi.fn(async () => '1630'),
}))

/**
 * "Matcha mot verifikat" on several ticked skattekonto rows: the candidates
 * are the verifikat whose 1630 movement the whole selection settles, with
 * rows of either sign and on different dates. The motivating case is an
 * imported voucher that netted two same-day events into one 1630 line
 * ("Intäktsränta" 1 000 and "Korrigerad intäktsränta" -400 booked as 600).
 */

const COMPANY = 'company-1'

interface Row {
  id: string
  transaktionsdatum: string
  transaktionstext: string
  belopp_skatteverket: number
  journal_entry_id: string | null
  is_ignored: boolean
  status: 'booked' | 'upcoming'
}

function row(id: string, date: string, belopp: number, extra: Partial<Row> = {}): Row {
  return {
    id,
    transaktionsdatum: date,
    transaktionstext: `Händelse ${id}`,
    belopp_skatteverket: belopp,
    journal_entry_id: null,
    is_ignored: false,
    status: 'booked',
    ...extra,
  }
}

/** A complete search: the rows, the window's 1630 entries, the links on them. */
function enqueueSearch(
  supabase: LedgerMock,
  enqueue: Enqueue,
  rows: Row[],
  entries: E[],
  linked: Array<{ journal_entry_id: string; belopp_skatteverket: number }> = [],
) {
  enqueue({ data: rows })
  enqueueLedger(supabase, enqueue, entries, { linked: { data: linked } })
}

const INTEREST = row('interest', '2026-04-04', 1000, { transaktionstext: 'Intäktsränta' })
const CORRECTION = row('correction', '2026-04-04', -400, { transaktionstext: 'Korrigerad intäktsränta' })
const NET_INTEREST: E = { id: 'net-interest', voucher: 40, date: '2026-04-04', lines: [['1630', 600, 0], ['8314', 0, 600]], description: 'Intäktsränta' }
const OTHER_INTEREST: E = { id: 'other-interest', voucher: 33, date: '2026-03-25', lines: [['1630', 250, 0], ['8314', 0, 250]] }

describe('findGroupMatchCandidates', () => {
  it.each([
    {
      label: 'interest and its correction (1 000 - 400 = 600)',
      rows: [INTEREST, CORRECTION],
      entry: NET_INTEREST,
      amount: 600,
    },
    {
      label: 'credited preliminary tax and final tax (120 000 - 115 000 = 5 000)',
      rows: [
        row('prel', '2026-12-05', 120000, { transaktionstext: 'Tillgodoförd debiterad preliminärskatt' }),
        row('final', '2026-12-05', -115000, { transaktionstext: 'Slutlig skatt' }),
      ],
      entry: { id: 'net-tax', voucher: 150, date: '2026-12-05', lines: [['1630', 5000, 0], ['2510', 0, 5000]] } as E,
      amount: 5000,
    },
  ])('matches the voucher that netted $label', async ({ rows, entry, amount }) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [entry, OTHER_INTEREST])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, rows.map((r) => r.id))

    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      journal_entry_id: entry.id,
      matched_amount: amount,
      matched_side: 'debit',
    })
    expect(candidates[0].joins_linked_count).toBeUndefined()
    expect(candidates[0].combined_with).toBeUndefined()
  })

  it('accepts rows on different dates and reads from 14 days before the first to 14 days after the last', async () => {
    const rows = [row('jan5', '2026-01-05', 500), row('jan20', '2026-01-20', 300)]
    const yearEnd: E = { id: 'sum', voucher: 9, date: '2026-01-31', lines: [['1630', 800, 0], ['8314', 0, 800]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [yearEnd])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, ['jan5', 'jan20'])

    expect(candidates.map((c) => c.journal_entry_id)).toEqual(['sum'])
    expect(ledgerWindows(supabase)).toEqual([{ from: '2025-12-22', to: '2026-02-03' }])
  })

  it.each([
    { label: 'not linked to anything yet', linked: [], net: 200, expected: { matched_amount: 200, joins_linked_count: undefined } },
    // The interest was linked first and explains the voucher's whole 1630
    // line. The payment and the charges it paid net to 0 and are booked in
    // the same voucher, so only here can they still find it.
    { label: 'that already carries the interest it nets to', linked: [-700], net: 0, expected: { matched_amount: 0, joins_linked_count: 1 } },
  ])('finds the month-end voucher more than 14 days after the last row, $label', async ({ linked, net, expected }) => {
    const rows = [
      row('tax', '2026-04-13', -4000, { transaktionstext: 'Avdragen skatt mars 2026' }),
      row('fee', '2026-04-13', -6000, { transaktionstext: 'Arbetsgivaravgift mars 2026' }),
      row('payment', '2026-04-14', 10000 + net, { transaktionstext: 'Inbetalning bokförd 260413' }),
    ]
    const monthEnd: E = {
      id: 'month-end',
      voucher: 91,
      date: '2026-04-30',
      lines: [
        ['1630', Math.max(net, 0), linked.length ? 700 : 0],
        ['1930', 0, 10000 + net],
        ['2710', 4000, 0],
        ['2731', 6000, 0],
        ...(linked.length ? [['8423', 700, 0] as [string, number, number]] : []),
      ],
    }
    const nextMonth: E = { ...monthEnd, id: 'next-month', voucher: 104, date: '2026-05-01' }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [monthEnd, nextMonth], linked.map((belopp_skatteverket) => ({ journal_entry_id: 'month-end', belopp_skatteverket })))

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, rows.map((r) => r.id))

    expect(candidates.map((c) => c.journal_entry_id)).toEqual(['month-end'])
    expect(candidates[0].matched_amount).toBe(expected.matched_amount)
    expect(candidates[0].joins_linked_count).toBe(expected.joins_linked_count)
    expect(ledgerWindows(supabase)).toEqual([{ from: '2026-03-30', to: '2026-04-30' }])
  })

  it('does not offer events that net to 0 a month-end voucher that books none of them', async () => {
    const rows = [
      row('tax', '2026-04-13', -4000, { transaktionstext: 'Avdragen skatt mars 2026' }),
      row('fee', '2026-04-13', -6000, { transaktionstext: 'Arbetsgivaravgift mars 2026' }),
      row('payment', '2026-04-14', 10000, { transaktionstext: 'Inbetalning bokförd 260413' }),
    ]
    // Its own row explains it in full, so any events that net to 0 add up.
    const interest: E = { id: 'interest-only', voucher: 92, date: '2026-04-30', lines: [['1630', 0, 700], ['8423', 700, 0]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [interest], [{ journal_entry_id: 'interest-only', belopp_skatteverket: -700 }])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, rows.map((r) => r.id))

    expect(candidates).toEqual([])
  })

  it('does not offer a month-end voucher whose lines already speak for an earlier group of the same amounts', async () => {
    const group = (n: number) => [
      row(`tax-${n}`, '2026-04-13', -4000, { transaktionstext: 'Avdragen skatt mars 2026' }),
      row(`fee-${n}`, '2026-04-13', -6000, { transaktionstext: 'Arbetsgivaravgift mars 2026' }),
      row(`payment-${n}`, '2026-04-14', 10000, { transaktionstext: 'Inbetalning bokförd 260413' }),
    ]
    const monthEnd: E = {
      id: 'month-end',
      voucher: 91,
      date: '2026-04-30',
      lines: [['1630', 0, 700], ['1930', 0, 10000], ['2710', 4000, 0], ['2731', 6000, 0], ['8423', 700, 0]],
    }
    const linked = [-700, ...group(1).map((r) => r.belopp_skatteverket)]
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, group(2), [monthEnd], linked.map((belopp_skatteverket) => ({ journal_entry_id: 'month-end', belopp_skatteverket })))

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, group(2).map((r) => r.id))

    expect(candidates).toEqual([])
  })

  it('does not offer a month-end voucher its own row explains in full, when the sum only equals one of its lines', async () => {
    const rows = [
      row('tax', '2026-04-13', -8000, { transaktionstext: 'Avdragen skatt mars 2026' }),
      row('fee', '2026-04-13', -12000, { transaktionstext: 'Arbetsgivaravgift mars 2026' }),
      row('payment', '2026-04-14', 10000, { transaktionstext: 'Inbetalning bokförd 260413' }),
    ]
    // 1630 moves by -10 000, which the linked row is. That row and the
    // selection are -20 000 together: the credit line, not the movement.
    // Every event has a line of its own, so only the movement tells.
    const settled: E = { id: 'settled', voucher: 93, date: '2026-04-30', lines: [['1630', 10000, 0], ['1630', 0, 20000], ['2710', 8000, 0], ['2731', 12000, 0], ['1930', 0, 10000], ['2510', 10000, 0], ['2999', 0, 10000]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [settled], [{ journal_entry_id: 'settled', belopp_skatteverket: -10000 }])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, rows.map((r) => r.id))

    expect(candidates).toEqual([])
  })

  // The payment and the preliminary tax net to 0, so the rest of the selection
  // is what the voucher's sum is weighed against.
  it.each([
    {
      label: "the next declaration's voucher, for the same salaries",
      rest: [
        row('tax', '2026-04-13', -16223, { transaktionstext: 'Avdragen skatt mars 2026' }),
        row('fee', '2026-04-13', -23414, { transaktionstext: 'Arbetsgivaravgift mars 2026' }),
      ],
      lines: [['1630', 0, 39637], ['2710', 16223, 0], ['2731', 23414, 0]],
      linked: [],
    },
    { label: 'a voucher that books only the interest', rest: [row('interest', '2026-04-04', -12, { transaktionstext: 'Kostnadsränta' })], lines: [['1630', 0, 12], ['8423', 12, 0]], linked: [] },
    {
      label: 'a voucher with one linked row that books only the interest beside it',
      rest: [row('interest', '2026-04-04', -12, { transaktionstext: 'Kostnadsränta' })],
      lines: [['1630', 0, 512], ['8423', 12, 0], ['6992', 500, 0]],
      linked: [-500],
    },
  ] as Array<{ label: string; rest: Row[]; lines: E['lines']; linked: number[] }>)('does not offer a selection with a part that nets to 0 $label', async ({ rest, lines, linked }) => {
    const rows = [
      row('payment', '2026-04-13', 10000, { transaktionstext: 'Inbetalning bokförd 260413' }),
      row('prel', '2026-04-13', -10000, { transaktionstext: 'Debiterad preliminärskatt' }),
      ...rest,
    ]
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [{ id: 'other', voucher: 94, date: '2026-04-30', lines }], linked.map((belopp_skatteverket) => ({ journal_entry_id: 'other', belopp_skatteverket })))

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, rows.map((r) => r.id))

    expect(candidates).toEqual([])
  })

  it("does not offer one declaration's tax and fee the next month's voucher for the same salaries", async () => {
    const rows = [
      row('tax-mar', '2026-04-13', -16223, { transaktionstext: 'Avdragen skatt mars 2026' }),
      row('fee-mar', '2026-04-13', -23414, { transaktionstext: 'Arbetsgivaravgift mars 2026' }),
    ]
    const march: E = { id: 'march', voucher: 61, date: '2026-03-27', lines: [['1630', 0, 39637], ['2710', 16223, 0], ['2731', 23414, 0]] }
    const april: E = { ...march, id: 'april', voucher: 91, date: '2026-04-30' }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [march, april])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, ['tax-mar', 'fee-mar'])

    expect(candidates.map((c) => c.journal_entry_id)).toEqual(['march'])
    expect(ledgerWindows(supabase)).toEqual([{ from: '2026-03-01', to: '2026-04-27' }])
  })

  it("does not offer tax and fee ticked with a fixed preliminary tax the next month's voucher for the same amounts", async () => {
    const rows = [
      row('tax-mar', '2026-04-13', -16223, { transaktionstext: 'Avdragen skatt mars 2026' }),
      row('fee-mar', '2026-04-13', -23414, { transaktionstext: 'Arbetsgivaravgift mars 2026' }),
      row('prel', '2026-04-13', -10000, { transaktionstext: 'Debiterad preliminärskatt' }),
    ]
    const march: E = { id: 'march', voucher: 61, date: '2026-03-31', lines: [['1630', 0, 49637], ['2510', 10000, 0], ['2710', 16223, 0], ['2731', 23414, 0]] }
    const april: E = { ...march, id: 'april', voucher: 91, date: '2026-04-30' }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [march, april])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, rows.map((r) => r.id))

    expect(candidates.map((c) => c.journal_entry_id)).toEqual(['march'])
    expect(ledgerWindows(supabase)).toEqual([{ from: '2026-03-30', to: '2026-04-27' }])
  })

  it('finds the month-end voucher for events of no employer declaration, with nothing paid in', async () => {
    const rows = [
      row('prel', '2026-04-13', -10000, { transaktionstext: 'Debiterad preliminärskatt' }),
      row('interest', '2026-04-04', -12, { transaktionstext: 'Kostnadsränta' }),
    ]
    const monthEnd: E = { id: 'month-end', voucher: 91, date: '2026-04-30', lines: [['1630', 0, 10012], ['2510', 10000, 0], ['8423', 12, 0]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [monthEnd])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, rows.map((r) => r.id))

    expect(candidates.map((c) => c.journal_entry_id)).toEqual(['month-end'])
  })

  it('widens the window to the declaration month every row names', async () => {
    const rows = [
      row('tax-may', '2026-06-12', -16223, { transaktionstext: 'Avdragen skatt maj 2026' }),
      row('fee-may', '2026-06-12', -23414, { transaktionstext: 'Arbetsgivaravgift maj 2026' }),
    ]
    const a121: E = { id: 'a121', voucher: 121, date: '2026-05-12', lines: [['1630', 0, 39637], ['2710', 16223, 0], ['2731', 23414, 0]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [a121])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, ['tax-may', 'fee-may'])

    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({ journal_entry_id: 'a121', matched_amount: 39637, matched_side: 'credit' })
    expect(ledgerWindows(supabase)[0].from).toBe('2026-05-01')
  })

  it('offers nothing when no voucher carries the exact sum', async () => {
    const rows = [row('x', '2026-01-05', 500), row('y', '2026-01-05', 300)]
    const close: E = { id: 'close', voucher: 3, date: '2026-01-05', lines: [['1630', 799, 0], ['8314', 0, 799]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [close])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, ['x', 'y'])
    expect(candidates).toEqual([])
  })

  it('offers nothing without reading links when the window holds no 1630 entry', async () => {
    const rows = [INTEREST, CORRECTION]
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, ['interest', 'correction'])
    expect(candidates).toEqual([])
    // The row read only: no link read on skattekonto_transactions follows.
    expect(findCalls('skattekonto_transactions', 'select')).toHaveLength(1)
  })

  it('joins a voucher that already carries a link when the whole group still settles it', async () => {
    const agi: E = { id: 'agi', voucher: 70, date: '2026-03-12', lines: [['1630', 0, 10000], ['2710', 4000, 0], ['2731', 6000, 0]] }
    const rows = [row('part1', '2026-03-12', -2500), row('part2', '2026-03-12', -3500)]
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [agi], [{ journal_entry_id: 'agi', belopp_skatteverket: -4000 }])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, ['part1', 'part2'])

    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({ journal_entry_id: 'agi', joins_linked_count: 1, matched_amount: 6000 })
  })

  it('never lists a voucher cancelled by an imported mirror voucher', async () => {
    const a177: E = { id: 'a177', voucher: 177, date: '2026-07-13', lines: [['1630', 0, 7704], ['2940', 7704, 0]] }
    const a178: E = {
      id: 'a178',
      voucher: 178,
      date: '2026-07-13',
      lines: [['1630', 7704, 0], ['2940', 0, 7704]],
      description: 'Korrigering av ver.nr. A177',
    }
    const rows = [row('p1', '2026-07-13', -4000), row('p2', '2026-07-13', -3704)]
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [a177, a178])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, ['p1', 'p2'])
    expect(candidates).toEqual([])
  })

  it('orders candidates nearest the earliest row first, then by voucher number descending', async () => {
    const rows = [row('x', '2026-01-05', 500), row('y', '2026-01-05', 300)]
    const later: E = { id: 'later', voucher: 20, date: '2026-01-10', lines: [['1630', 800, 0]] }
    const nearLow: E = { id: 'near-low', voucher: 11, date: '2026-01-04', lines: [['1630', 800, 0]] }
    const nearHigh: E = { id: 'near-high', voucher: 12, date: '2026-01-06', lines: [['1630', 800, 0]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSearch(supabase, enqueue, rows, [later, nearLow, nearHigh])

    const { candidates } = await findGroupMatchCandidates(supabase as never, COMPANY, ['x', 'y'])
    expect(candidates.map((c) => c.journal_entry_id)).toEqual(['near-high', 'near-low', 'later'])
  })

  it('throws a search error, not an empty list, when the ledger cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [INTEREST, CORRECTION] })
    enqueue({ data: null, error: { message: 'timeout' } })

    const err = await findGroupMatchCandidates(supabase as never, COMPANY, ['interest', 'correction']).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.name).not.toBe('SkattekontoMatchError')
    expect(err.message).toMatch(/^Kunde inte söka kandidater/)
  })

  describe('refuses a selection that cannot be linked', () => {
    it('fewer than two distinct rows, before any read', async () => {
      const { supabase, findCalls } = createQueuedMockSupabase()
      await expect(findGroupMatchCandidates(supabase as never, COMPANY, ['a', 'a'])).rejects.toMatchObject({
        name: 'SkattekontoMatchError',
        code: 'INVALID_CANDIDATE',
      })
      expect(findCalls('skattekonto_transactions', 'select')).toHaveLength(0)
    })

    it('more than 50 rows, before any read', async () => {
      const { supabase, findCalls } = createQueuedMockSupabase()
      const ids = Array.from({ length: 51 }, (_, i) => `row-${i}`)
      await expect(findGroupMatchCandidates(supabase as never, COMPANY, ids)).rejects.toMatchObject({
        code: 'INVALID_CANDIDATE',
      })
      expect(findCalls('skattekonto_transactions', 'select')).toHaveLength(0)
    })

    it.each([
      { label: 'a row missing for the company', data: [INTEREST], error: null, code: 'TRANSACTION_NOT_FOUND' },
      { label: 'a row already linked', data: [INTEREST, { ...CORRECTION, journal_entry_id: 'je-1' }], error: null, code: 'ALREADY_BOOKED' },
      { label: 'an ignored row', data: [INTEREST, { ...CORRECTION, is_ignored: true }], error: null, code: 'ROW_IGNORED' },
      { label: 'a kommande row', data: [INTEREST, { ...CORRECTION, status: 'upcoming' }], error: null, code: 'INVALID_CANDIDATE' },
    ])('$label', async ({ data, error, code }) => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data, error })
      await expect(
        findGroupMatchCandidates(supabase as never, COMPANY, ['interest', 'correction']),
      ).rejects.toMatchObject({ name: 'SkattekontoMatchError', code })
      // Refused before the ledger is read.
      expect(findCalls('journal_entries', 'select')).toHaveLength(0)
      expect(supabase.rpc).not.toHaveBeenCalled()
    })

    it('a failed row read throws the read error, not TRANSACTION_NOT_FOUND', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
      const failed = findGroupMatchCandidates(supabase as never, COMPANY, ['interest', 'correction'])
      await expect(failed).rejects.toMatchObject({ code: '57014' })
      await expect(failed).rejects.not.toMatchObject({ name: 'SkattekontoMatchError' })
      expect(findCalls('journal_entries', 'select')).toHaveLength(0)
    })
  })
})

describe('matchSkattekontoToEntry with a ticked opposite-sign group', () => {
  it('links both rows to the netted voucher in one guarded update', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        { id: 'interest', belopp_skatteverket: 1000, journal_entry_id: null, is_ignored: false, status: 'booked' },
        { id: 'correction', belopp_skatteverket: -400, journal_entry_id: null, is_ignored: false, status: 'booked' },
      ],
    })
    enqueue({
      data: {
        id: 'net-interest',
        status: 'posted',
        lines: NET_INTEREST.lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
      },
    })
    enqueue({ data: [] }) // no rows already on the voucher
    enqueue({ data: [{ id: 'interest' }, { id: 'correction' }] })

    await expect(
      matchSkattekontoToEntry(supabase as never, COMPANY, 'interest', 'net-interest', ['correction']),
    ).resolves.toBeUndefined()
    expect(findCalls('skattekonto_transactions', 'update')).toHaveLength(1)
    expect(findCalls('skattekonto_transactions', 'in')).toContainEqual(['id', ['interest', 'correction']])
  })
})
