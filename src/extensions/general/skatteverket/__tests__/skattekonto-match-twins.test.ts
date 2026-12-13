import { describe, it, expect, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { enqueueLedger, ledgerWindows, type LedgerEntry as E } from './ledger-read-fixture'
import {
  clusterProbesByWindow,
  findLedgerTwinCandidates,
  findLedgerTwinCandidatesForIds,
  findMatchSuggestionsBulk,
} from '../lib/skattekonto-match'
import { findSkattekontoLedgerTwins, ledgerTwinMessage } from '../lib/skattekonto-booking'

// The company's skattekonto account (lib/skatteverket/skattekonto-account.ts):
// 1630 here, what every company resolved to before the setting existed.
vi.mock('@/lib/skatteverket/skattekonto-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skatteverket/skattekonto-account')>()),
  resolveSkattekontoAccount: vi.fn(async () => '1630'),
}))

/**
 * accounted#1300: a company migrates in by SIE (its 1630 events come along as
 * imported verifikat) and then connects the Skatteverket feed. The booking
 * guard asks findLedgerTwinCandidates whether the ledger already holds each
 * row's event; the proposals learn to pair identical rows with identical
 * imported verifikat instead of leaving both unproposed.
 */

const COMPANY = 'company-1'

function skv(id: string, belopp: number, datum = '2026-02-01', text = 'Kostnadsränta') {
  return { id, transaktionsdatum: datum, transaktionstext: text, belopp_skatteverket: belopp, journal_entry_id: null }
}

// Imported interest verifikat (1 kr kostnadsränta: D 8423 / C 1630).
const IMP_A: E = { id: 'imp-a', voucher: 185, date: '2026-02-01', lines: [['1630', 0, 1], ['8423', 1, 0]], description: 'Kostnadsränta (import)' }
const IMP_B: E = { id: 'imp-b', voucher: 186, date: '2026-02-01', lines: [['1630', 0, 1], ['8423', 1, 0]], description: 'Kostnadsränta (import)' }

describe('findLedgerTwinCandidates', () => {
  it('answers every row from one read of the window: a twin for one, nothing for the other', async () => {
    const payment: E = { id: 'pay', voucher: 190, date: '2026-02-10', lines: [['1630', 5794, 0], ['1930', 0, 5794]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [IMP_A, payment])
    enqueue({ data: [] }) // open rows on the probes' dates

    const out = await findLedgerTwinCandidates(supabase as never, COMPANY, [
      skv('interest', -1),
      skv('refund', 250, '2026-02-03', 'Utbetalning'),
      skv('pay-in', 5794, '2026-02-11', 'Inbetalning bokförd'),
    ])

    expect(out.get('interest')?.map((c) => c.journal_entry_id)).toEqual(['imp-a'])
    expect(out.get('interest')?.[0]).toMatchObject({ voucher_number: 185, matched_side: 'credit', matched_amount: 1 })
    expect(out.get('refund')).toEqual([])
    expect(out.get('pay-in')?.map((c) => c.journal_entry_id)).toEqual(['pay'])
    // One ledger read for all three rows.
    expect(ledgerWindows(supabase)).toHaveLength(1)
  })

  it('never counts an entry already linked to another row', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [IMP_A], { linked: { data: [{ journal_entry_id: 'imp-a', belopp_skatteverket: -1 }] } })
    enqueue({ data: [] })

    const out = await findLedgerTwinCandidates(supabase as never, COMPANY, [skv('interest', -1)])
    expect(out.get('interest')).toEqual([])
  })

  it('never counts a verifikat cancelled by an imported storno pair', async () => {
    const correction: E = {
      id: 'imp-a-korr',
      voucher: 187,
      date: '2026-02-01',
      lines: [['1630', 1, 0], ['8423', 0, 1]],
      description: 'Korrigering av ver.nr. A185',
    }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [IMP_A, correction])
    enqueue({ data: [] })

    const out = await findLedgerTwinCandidates(supabase as never, COMPANY, [skv('interest', -1)])
    expect(out.get('interest')).toEqual([])
  })

  it('reads live verifikat only: a cancelled draft (an abandoned booking keeps its lines) is no twin', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [])

    await findLedgerTwinCandidates(supabase as never, COMPANY, [skv('interest', -1)])
    expect(supabase.rpc.mock.calls.map(([, args]) => args.p_statuses)).toEqual([['posted', 'reversed']])
    expect(findCalls('journal_entries', 'in')).toEqual([['status', ['draft']]])
    expect(findCalls('journal_entries', 'neq')).toEqual([])
  })

  it('keeps a batch window per row: rows three months apart each get only their own twin and same-day companions', async () => {
    const jan: E = { id: 'imp-jan', voucher: 201, date: '2026-01-05', lines: [['1630', 0, 1], ['8423', 1, 0]] }
    const apr: E = { id: 'imp-apr', voucher: 202, date: '2026-04-06', lines: [['1630', 0, 1], ['8423', 1, 0]] }
    // Carries the April row together with a second open April row (1 + 2 kr).
    const aprBoth: E = { id: 'imp-apr-both', voucher: 203, date: '2026-04-06', lines: [['1630', 0, 3], ['8423', 3, 0]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    // January's window read ...
    enqueueLedger(supabase, enqueue, [jan])
    enqueue({ data: [{ ...skv('p-jan', -1, '2026-01-05'), status: 'booked' }] }) // open rows that day
    // ... then April's.
    enqueueLedger(supabase, enqueue, [apr, aprBoth])
    enqueue({
      data: [
        { ...skv('p-apr', -1, '2026-04-06'), status: 'booked' },
        { ...skv('c-apr', -2, '2026-04-06', 'Förseningsavgift'), status: 'booked' },
      ],
    })

    const out = await findLedgerTwinCandidates(supabase as never, COMPANY, [
      skv('p-apr', -1, '2026-04-06'),
      skv('p-jan', -1, '2026-01-05'),
    ])

    // Each month reads its own window (28 days back: a row's group may hold
    // a row 14 days earlier, whose verifikat may lie 14 days before that);
    // nothing in between is read.
    expect(ledgerWindows(supabase).map((w) => w.from)).toEqual(['2025-12-08', '2026-03-09'])
    expect(out.get('p-jan')?.map((c) => c.journal_entry_id)).toEqual(['imp-jan'])
    expect(out.get('p-apr')?.map((c) => c.journal_entry_id).sort()).toEqual(['imp-apr', 'imp-apr-both'])
    const combined = out.get('p-apr')?.find((c) => c.journal_entry_id === 'imp-apr-both')
    expect(combined?.combined_with?.map((c) => c.id)).toEqual(['c-apr'])
  })

  it('never reads the span between rows years apart: work follows the rows, not the batch span', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, []) // 2023 window: no 1630 entries
    enqueueLedger(supabase, enqueue, []) // 2026 window: no 1630 entries

    const out = await findLedgerTwinCandidates(supabase as never, COMPANY, [
      skv('old', -1, '2023-01-10'),
      skv('new', -1, '2026-01-10'),
    ])

    expect(out).toEqual(new Map([['old', []], ['new', []]]))
    expect(ledgerWindows(supabase)).toEqual([
      { from: '2022-12-13', to: '2023-02-07' },
      { from: '2025-12-13', to: '2026-02-07' },
    ])
  })

  it('does not let opposite-sign rows of the day crowd a same-sign companion out of the combined pool', async () => {
    // One verifikat carries 1 + 2 kr of interest; the day also has ten
    // refunds (positive rows), which sort before the 2 kr companion by id.
    const both: E = { id: 'imp-both', voucher: 210, date: '2026-02-01', lines: [['1630', 0, 3], ['8423', 3, 0]] }
    const refunds = Array.from({ length: 10 }, (_, i) => ({
      ...skv(`a-refund-${i}`, 100 + i, '2026-02-01', 'Utbetalning'),
      status: 'booked',
    }))
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [both])
    enqueue({ data: [...refunds, { ...skv('z-fee', -2, '2026-02-01', 'Förseningsavgift'), status: 'booked' }] })

    const out = await findLedgerTwinCandidates(supabase as never, COMPANY, [skv('interest', -1)])
    expect(out.get('interest')?.[0]?.combined_with?.map((c) => c.id)).toEqual(['z-fee'])
  })

  it('returns both twins of one row with two imported verifikat on different dates, and the refusal names both', async () => {
    // One 5 kr row; the previous system booked 5 kr on 1630 twice, four days
    // apart. Too ambiguous to propose, so the booking guard must refuse it.
    const first: E = { id: 'imp-5a', voucher: 185, date: '2026-02-01', lines: [['1630', 0, 5], ['8423', 5, 0]] }
    const second: E = { id: 'imp-5b', voucher: 186, date: '2026-02-05', lines: [['1630', 0, 5], ['8423', 5, 0]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [first, second])
    enqueue({ data: [] })

    const twins = await findSkattekontoLedgerTwins(supabase as never, COMPANY, [skv('five', -5)])

    expect(twins.get('five')?.map((t) => t.journal_entry_id)).toEqual(['imp-5a', 'imp-5b'])
    const message = ledgerTwinMessage(twins.get('five') ?? [], { account: '1630' })
    expect(message).toContain('verifikat A185 (2026-02-01) och verifikat A186 (2026-02-05)')
    expect(message).toContain('Koppla raden till rätt verifikat')
  })

  it('returns an empty list per row, after one read, when the window has no 1630 entries', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [])

    const out = await findLedgerTwinCandidates(supabase as never, COMPANY, [skv('a', -1), skv('b', -8)])
    expect(out).toEqual(new Map([['a', []], ['b', []]]))
    expect(ledgerWindows(supabase)).toHaveLength(1)
    // No links, settlements, companions or AGI entries are read for an empty window.
    expect(supabase.from.mock.calls.map(([table]) => table)).toEqual(['journal_entries'])
  })

  it('fails closed when the link read fails: a linked entry must never pass for a twin', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [IMP_A], { linked: { error: { message: 'timeout' } } })

    await expect(
      findLedgerTwinCandidates(supabase as never, COMPANY, [skv('interest', -1)]),
    ).rejects.toThrow(/Kunde inte söka kandidater/)
  })
})

describe('clusterProbesByWindow', () => {
  it('groups rows whose windows overlap or lie within a month, and splits rows further apart', () => {
    const clusters = clusterProbesByWindow([
      skv('mar', -1, '2026-03-06'),
      skv('jan', -1, '2026-01-05'),
      skv('feb', -1, '2026-02-15'), // window from 2026-01-18: overlaps January's (to 2026-02-02)
      skv('old', -1, '2023-06-01'),
    ])
    expect(clusters.map((c) => c.map((p) => p.id))).toEqual([['old'], ['jan', 'feb', 'mar']])
  })

  it('reaches a combined window back to its AGI period start', () => {
    // "Avdragen skatt maj 2026" drawn 2026-06-12 accepts a verifikat from 2026-05-01.
    const clusters = clusterProbesByWindow([
      skv('april', -1, '2026-03-20'),
      skv('agi', -1, '2026-06-12', 'Avdragen skatt maj 2026'),
    ])
    expect(clusters).toHaveLength(1)
  })
})

describe('findLedgerTwinCandidatesForIds', () => {
  it('reads the open rows, then searches them', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [skv('interest', -1)] }) // open rows for the ids
    enqueueLedger(supabase, enqueue, [IMP_A])
    enqueue({ data: [] })

    const out = await findLedgerTwinCandidatesForIds(supabase as never, COMPANY, ['interest', 'booked-row'])
    expect(out.get('interest')?.map((c) => c.journal_entry_id)).toEqual(['imp-a'])
    // A booked (or ignored, or unknown) id is not open: left for the booking gates.
    expect(out.has('booked-row')).toBe(false)
    expect(findCalls('skattekonto_transactions', 'is')[0]).toEqual(['journal_entry_id', null])
  })

  it('makes no query for an empty id list', async () => {
    const { supabase } = createQueuedMockSupabase()
    const out = await findLedgerTwinCandidatesForIds(supabase as never, COMPANY, [])
    expect(out.size).toBe(0)
    expect(supabase.from).not.toHaveBeenCalled()
  })
})

describe('findMatchSuggestionsBulk: interchangeable identical rows', () => {
  it('pairs two identical rows with two identical imported verifikat one to one', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [IMP_A, IMP_B])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [skv('r1', -1), skv('r2', -1)])

    expect(out.get('r1')?.journal_entry_id).toBe('imp-a')
    expect(out.get('r2')?.journal_entry_id).toBe('imp-b')
  })

  it('also pairs them when the verifikat sit on different dates inside the window', async () => {
    const later: E = { ...IMP_B, date: '2026-02-04' }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [IMP_A, later])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [skv('r1', -1), skv('r2', -1)])
    expect(new Set([out.get('r1')?.journal_entry_id, out.get('r2')?.journal_entry_id])).toEqual(
      new Set(['imp-a', 'imp-b']),
    )
  })

  it('proposes live verifikat only, the same set the booking guard reads', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [])

    await findMatchSuggestionsBulk(supabase as never, COMPANY, [skv('r1', -1)])
    expect(supabase.rpc.mock.calls.map(([, args]) => args.p_statuses)).toEqual([['posted', 'reversed']])
    expect(findCalls('journal_entries', 'in')).toEqual([['status', ['draft']]])
  })

  it('leaves one row against two verifikat on different dates unproposed (genuinely ambiguous)', async () => {
    const later: E = { ...IMP_B, date: '2026-02-05' }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [IMP_A, later])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [skv('r1', -1)])
    expect(out.size).toBe(0)
  })

  it('leaves an existing combined proposal alone: the pairing only fills rows nothing else proposed', async () => {
    const both: E = { id: 'imp-both', voucher: 188, date: '2026-02-01', lines: [['1630', 0, 2], ['8423', 2, 0]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [IMP_A, IMP_B, both])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [skv('r1', -1), skv('r2', -1)])
    expect(out.get('r1')?.journal_entry_id).toBe('imp-both')
    expect(out.get('r2')?.journal_entry_id).toBe('imp-both')
    expect(out.get('r1')?.combined_with?.map((c) => c.id)).toEqual(['r2'])
  })

  it('does not pair rows whose texts differ: they are not interchangeable', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [IMP_A, IMP_B])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      skv('r1', -1, '2026-02-01', 'Kostnadsränta'),
      skv('r2', -1, '2026-02-01', 'Förseningsavgift'),
    ])
    expect(out.size).toBe(0)
  })

  it('does not pair them when another open row also wants one of the verifikat', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [IMP_A, IMP_B])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      skv('r1', -1),
      skv('r2', -1),
      // A third 1 kr row three days later sees the same two verifikat.
      skv('r3', -1, '2026-02-04'),
    ])
    expect(out.size).toBe(0)
  })
})

// PH 175: an enskild firma whose imported books run the skattekonto on 2012.
describe('ledger twins on 2012', () => {
  it('finds the imported verifikat on 2012 and looks on 2012 only', async () => {
    const fskatt: E = { id: 'imp-f', voucher: 12, date: '2026-02-12', lines: [['2012', 3000, 0], ['1930', 0, 3000]] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLedger(supabase, enqueue, [fskatt])

    const out = await findLedgerTwinCandidates(
      supabase as never,
      COMPANY,
      [skv('pay-in', 3000, '2026-02-13', 'Inbetalning bokförd')],
      '2012',
    )

    expect(out.get('pay-in')?.map((c) => c.journal_entry_id)).toEqual(['imp-f'])
    expect(supabase.rpc.mock.calls.map(([, args]) => args.p_accounts)).toEqual([['2012']])
    expect(ledgerTwinMessage(out.get('pay-in') ?? [], { account: '2012' })).toContain('på konto 2012')
  })
})
