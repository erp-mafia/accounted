import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const linkMock = vi.fn()
vi.mock('@/lib/skatteverket/skattekonto-link', async (original) => ({
  ...(await original<typeof import('@/lib/skatteverket/skattekonto-link')>()),
  linkSkattekontoRow: (...args: unknown[]) => linkMock(...args),
}))
const inBooksMock = vi.fn()
vi.mock('@/lib/company/skattekonto-in-books', async (original) => ({
  ...(await original<typeof import('@/lib/company/skattekonto-in-books')>()),
  readSkattekontoInBooks: (...args: unknown[]) => inBooksMock(...args),
}))

import {
  exactPairs,
  linkExactSkattekontoMatches,
  releaseReversedLinks,
  withoutRivalRows,
  type ExactLinkRow,
} from '../lib/skattekonto-exact-links'
import type { EntryView, OpenRowMatches, SkattekontoMatchCandidate } from '../lib/skattekonto-match'

const COMPANY = 'company-1'

function row(
  id: string,
  belopp: number,
  date = '2026-11-12',
  removed: string | null = null,
  text = 'Inbetalning bokförd',
): ExactLinkRow {
  return { id, transaktionsdatum: date, transaktionstext: text, belopp_skatteverket: belopp, link_removed_at: removed }
}

interface EntrySpec {
  id: string
  date?: string
  text?: string
  status?: 'draft' | 'posted'
  /** Lines on the skattekonto account, debit positive. */
  lines: number[]
  linked?: number[]
}

/** The matcher's answer for these rows: who each row could settle alone, and the proposal. */
function matches(
  entries: EntrySpec[],
  candidates: Record<string, string[]>,
  suggestions: Record<string, string> = Object.fromEntries(
    Object.entries(candidates).flatMap(([r, e]) => (e.length > 0 ? [[r, e[0]]] : [])),
  ),
): OpenRowMatches {
  const candidate = (id: string): SkattekontoMatchCandidate => {
    const e = entries.find((x) => x.id === id)!
    return {
      journal_entry_id: id,
      voucher_number: 1,
      voucher_series: 'A',
      entry_date: e.date ?? '2026-11-12',
      description: e.text ?? '',
      status: e.status ?? 'posted',
      matched_amount: 0,
      matched_side: 'debit',
      matched_via_agi_period: false,
    }
  }
  return {
    entryViews: new Map(
      entries.map((e): [string, EntryView] => [
        e.id,
        {
          entry: {
            id: e.id,
            voucher_number: 1,
            voucher_series: 'A',
            entry_date: e.date ?? '2026-11-12',
            description: '',
            status: e.status ?? 'posted',
          },
          lines: e.lines.map((l) => ({
            account_number: '1630',
            debit_amount: Math.max(l, 0),
            credit_amount: Math.max(-l, 0),
          })),
          otherLines: [],
          linked: e.linked ?? [],
        },
      ]),
    ),
    candidatesByRow: new Map(Object.entries(candidates).map(([r, ids]) => [r, ids.map(candidate)])),
    suggestions: new Map(Object.entries(suggestions).map(([r, id]) => [r, candidate(id)])),
    account: '1630',
  }
}

const paired = (rows: ExactLinkRow[], m: OpenRowMatches) => exactPairs(rows, m).map((p) => [p.row.id, p.entryId])

describe('exactPairs', () => {
  it('pairs a row with the only posted verifikat whose whole movement is its amount', () => {
    expect(paired([row('r', 5000)], matches([{ id: 'E', lines: [5000] }], { r: ['E'] }))).toEqual([['r', 'E']])
    expect(paired([row('r', -1234.5)], matches([{ id: 'E', lines: [-1000, -234.5] }], { r: ['E'] }))).toEqual([['r', 'E']])
  })

  it('allows three days between them, either way, and not four', () => {
    const at = (date: string) => paired([row('r', 5000)], matches([{ id: 'E', date, lines: [5000] }], { r: ['E'] }))
    expect(at('2026-11-09')).toHaveLength(1)
    expect(at('2026-11-15')).toHaveLength(1)
    expect(at('2026-11-08')).toHaveLength(0)
    expect(at('2026-11-16')).toHaveLength(0)
  })

  it.each<[string, ExactLinkRow[], OpenRowMatches]>([
    ['a second verifikat could settle the row', [row('r', 5000)], matches([{ id: 'E', lines: [5000] }, { id: 'F', lines: [5000] }], { r: ['E', 'F'] })],
    ['another open row could be settled by the verifikat', [row('r', 5000), row('s', 5000)], matches([{ id: 'E', lines: [5000] }], { r: ['E'], s: ['E'] }, { r: 'E' })],
    ['the verifikat is a draft', [row('r', 5000)], matches([{ id: 'E', status: 'draft', lines: [5000] }], { r: ['E'] })],
    ['the verifikat already holds a row', [row('r', 5000)], matches([{ id: 'E', lines: [5000, 300, -300], linked: [300, -300] }], { r: ['E'] })],
    ['only one line of the verifikat is the amount', [row('r', 5000)], matches([{ id: 'E', lines: [5000, -200] }], { r: ['E'] })],
    ['the verifikat differs by one ore', [row('r', 5000)], matches([{ id: 'E', lines: [5000.01] }], { r: ['E'] })],
    ['the matcher would not propose it', [row('r', 5000)], matches([{ id: 'E', lines: [5000] }], { r: ['E'] }, {})],
    ['a link was removed from the row before', [row('r', 5000, '2026-11-12', '2026-11-20T08:00:00Z')], matches([{ id: 'E', lines: [5000] }], { r: ['E'] })],
    ['the row is 0 kr', [row('r', 0)], matches([{ id: 'E', lines: [100, -100] }], { r: ['E'] })],
    ['nothing matches', [row('r', 5000)], matches([], {})],
  ])('leaves the row to a person when %s', (_why, rows, m) => {
    expect(paired(rows, m)).toEqual([])
  })

  describe('a row that names a declaration month', () => {
    // Skatteverket draws October's tax on 12 November. Booked on the draw it is
    // E; booked with October's salaries it is M, and E is November's.
    const tax = (text: string) => row('r', -8210, '2026-11-12', null, text)
    const entries = (m: Partial<EntrySpec> = {}): EntrySpec[] => [
      { id: 'E', date: '2026-11-12', lines: [-8210] },
      { id: 'M', date: '2026-10-12', lines: [-8210], ...m },
    ]
    const only = { r: ['E'] }

    it('is left to a person while a verifikat of the amount from that month has no row', () => {
      expect(paired([tax('Avdragen skatt okt 2026')], matches(entries(), only))).toEqual([])
      expect(paired([tax('Avdragen skatt okt 2026')], matches(entries({ date: '2026-10-01' }), only))).toEqual([])
    })

    it('is linked when that verifikat has a row of its own, is older, or has another amount', () => {
      const text = tax('Avdragen skatt okt 2026')
      const own = row('s', -8210, '2026-10-12', null, 'Avdragen skatt sep 2026')
      expect(paired([text, own], matches(entries(), { r: ['E'], s: ['M'] }))).toEqual([['r', 'E'], ['s', 'M']])
      expect(paired([text], matches(entries({ linked: [-8210] }), only))).toEqual([['r', 'E']])
      expect(paired([text], matches(entries({ date: '2026-09-30' }), only))).toEqual([['r', 'E']])
      expect(paired([text], matches(entries({ lines: [-8211] }), only))).toEqual([['r', 'E']])
    })

    it('a row that names no month is not held by it', () => {
      expect(paired([tax('Debiterad preliminärskatt')], matches(entries(), only))).toEqual([['r', 'E']])
    })

    it.each<[string, string, boolean]>([
      ['the same month', 'Visma A1048: avdragen skatt oktober 2026', true],
      ['no month', 'Avdragen skatt', true],
      ['another month', 'Avdragen skatt nov 2026', false],
      ['the same month of another year', 'Avdragen skatt okt 2025', false],
    ])('a verifikat whose text names %s: linked = %s', (_what, text, linked) => {
      const named = matches([{ id: 'E', date: '2026-11-12', lines: [-8210], text }], only)
      expect(paired([tax('Avdragen skatt okt 2026')], named)).toHaveLength(linked ? 1 : 0)
    })
  })
})

describe('withoutRivalRows', () => {
  const pair = { row: row('r', -2500), entryId: 'E', entryDate: '2026-11-14' }
  const other = (belopp: number, date: string) => ({ id: 'other', transaktionsdatum: date, belopp_skatteverket: belopp })
  /** The matcher never weighed the other row (linked, ignored, upcoming), or found nothing for it. */
  const notOpen = matches([], {})
  const unbooked = matches([], { other: [] })

  it('drops a pair when an equal row lies within 14 days of the row or the verifikat', () => {
    expect(withoutRivalRows([pair], [other(-2500, '2026-10-29')], notOpen)).toEqual([])
    expect(withoutRivalRows([pair], [other(-2500, '2026-11-28')], notOpen)).toEqual([])
  })

  it('looks 45 days away for an equal row nothing in the books can settle: the verifikat may be its', () => {
    expect(withoutRivalRows([pair], [other(-2500, '2026-10-12')], unbooked)).toEqual([])
    expect(withoutRivalRows([pair], [other(-2500, '2026-09-28')], unbooked)).toEqual([])
    expect(withoutRivalRows([pair], [other(-2500, '2026-12-29')], unbooked)).toEqual([])
    expect(withoutRivalRows([pair], [other(-2500, '2026-09-27'), other(-2500, '2026-12-30')], unbooked)).toEqual([pair])
    expect(withoutRivalRows([pair], [other(-2500, '2026-10-12')], notOpen)).toEqual([pair])
  })

  it('keeps it when the equal row is further away, has the other sign, or is the row itself', () => {
    expect(withoutRivalRows([pair], [other(-2500, '2026-10-28'), other(-2500, '2026-11-29')], notOpen)).toEqual([pair])
    expect(withoutRivalRows([pair], [other(2500, '2026-11-12')], notOpen)).toEqual([pair])
    expect(withoutRivalRows([pair], [{ ...other(-2500, '2026-11-12'), id: 'r' }], notOpen)).toEqual([pair])
  })
})

describe('linkExactSkattekontoMatches', () => {
  const one = matches([{ id: 'E', lines: [5000] }], { r: ['E'] })
  const two = matches([{ id: 'E', lines: [5000] }, { id: 'F', lines: [-70] }], { r: ['E'], s: ['F'] })

  /** A 5 000 kr row as the rival read answers it. */
  const near = (id: string, date: string) => ({ id, transaktionsdatum: date, belopp_skatteverket: '5000.00' })

  beforeEach(() => {
    vi.clearAllMocks()
    linkMock.mockReset().mockResolvedValue({})
    inBooksMock.mockReset().mockResolvedValue(true)
  })

  it('links through the shared link, on the company account, recorded as a rule', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [near('r', '2026-11-12')] })
    enqueue({ data: [] })
    await expect(linkExactSkattekontoMatches(supabase as never, COMPANY, [row('r', 5000)], one)).resolves.toEqual([
      { skattekonto_transaction_id: 'r', journal_entry_id: 'E' },
    ])
    expect(linkMock).toHaveBeenCalledExactlyOnceWith(supabase, COMPANY, 'r', 'E', {
      account: '1630',
      linkBasis: { basis: 'rule_amount_date', evidence: { rule_id: 'skattekonto_exact_match' } },
    })
  })

  it.each<[string, boolean, string, string[] | null]>([
    ['an equal row next week, linked, ignored or upcoming', false, '2026-11-19', null],
    ['an equal row next month, linked, ignored or upcoming', true, '2026-12-12', null],
    ["last month's equal row, open with no verifikat that fits", false, '2026-10-12', []],
    ["last month's equal row, open with a verifikat of its own", true, '2026-10-12', ['O']],
  ])('%s: linked = %s', async (_what, linked, date, candidates) => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [near('r', '2026-11-12'), near('s', date)] })
    enqueue({ data: [] })
    const entries = [{ id: 'E', lines: [5000] }, { id: 'O', date: '2026-10-12', lines: [5000] }]
    const answer = matches(entries, { r: ['E'], ...(candidates ? { s: candidates } : {}) })
    const result = await linkExactSkattekontoMatches(supabase as never, COMPANY, [row('r', 5000)], answer)
    expect(result).toHaveLength(linked ? 1 : 0)
    // Both sides of today, and never Kronofogden's own rows.
    expect(findCalls('skattekonto_transactions', 'in')).toEqual([['status', ['booked', 'upcoming']]])
    expect(findCalls('skattekonto_transactions', 'gte')).toEqual([['transaktionsdatum', '2026-09-28']])
    expect(findCalls('skattekonto_transactions', 'lte')).toEqual([['transaktionsdatum', '2026-12-27']])
  })

  it('reads nothing when no row qualifies', async () => {
    const { supabase, calls } = createQueuedMockSupabase()
    await expect(linkExactSkattekontoMatches(supabase as never, COMPANY, [row('r', 5000)], matches([], {}))).resolves.toEqual([])
    expect(calls).toHaveLength(0)
    expect(inBooksMock).not.toHaveBeenCalled()
  })

  it('links nothing when the skattekonto is kept outside the books', async () => {
    inBooksMock.mockResolvedValue(false)
    const { supabase } = createQueuedMockSupabase()
    await expect(linkExactSkattekontoMatches(supabase as never, COMPANY, [row('r', 5000)], one)).resolves.toEqual([])
    expect(linkMock).not.toHaveBeenCalled()
  })

  it('never links an ingaende balans', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: [{ id: 'E' }] })
    await expect(linkExactSkattekontoMatches(supabase as never, COMPANY, [row('r', 5000)], one)).resolves.toEqual([])
    expect(linkMock).not.toHaveBeenCalled()
  })

  it('a refused link leaves the others linked and is not reported', async () => {
    linkMock.mockImplementation(async (_s, _c, id: string) => {
      if (id === 'r') throw new Error('Transaktionen är redan kopplad till ett verifikat.')
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: [] })
    await expect(
      linkExactSkattekontoMatches(supabase as never, COMPANY, [row('r', 5000), row('s', -70)], two),
    ).resolves.toEqual([{ skattekonto_transaction_id: 's', journal_entry_id: 'F' }])
  })

  it.each(['rows', 'opening balances', 'in books'])('links nothing when the %s read fails', async (which) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    if (which === 'in books') inBooksMock.mockRejectedValue(new Error('boom'))
    enqueue(which === 'rows' ? { error: { message: 'boom' } } : { data: [] })
    enqueue({ error: { message: 'boom' } })
    await expect(linkExactSkattekontoMatches(supabase as never, COMPANY, [row('r', 5000)], one)).resolves.toEqual([])
    expect(linkMock).not.toHaveBeenCalled()
  })
})

describe('releaseReversedLinks', () => {
  const DAY = 24 * 3600 * 1000
  /** Rows on verifikat reversed so many days ago, linked by a person unless said otherwise. */
  const on = (id: string, daysAgo = 4, link_basis: string | null = null) => ({
    id: `row-${id}`,
    journal_entry_id: id,
    link_basis,
    entry: { updated_at: new Date(Date.now() - daysAgo * DAY).toISOString() },
  })
  const dead = (...ids: string[]) => ({ data: ids.map((id) => on(id)) })

  it('lets go of every link to a reversed verifikat, by verifikat, whoever made it', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue(dead('E', 'F'))
    enqueue({ data: [] }) // no split
    enqueue({ data: null })
    await releaseReversedLinks(supabase as never, COMPANY)
    // The evidence tells the database that the link ended with its verifikat.
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([
      [{ journal_entry_id: null, link_basis: null, link_evidence: { ended_with: 'verifikat' } }],
    ])
    const eqs = findCalls('skattekonto_transactions', 'eq')
    expect(eqs).toContainEqual(['entry.status', 'reversed'])
    expect(eqs.filter(([column]) => column === 'company_id')).toHaveLength(2)
    expect(findCalls('skattekonto_transactions', 'in')).toEqual([['journal_entry_id', ['E', 'F']]])
  })

  it("gives a person's link three days, so an accidental storno can be undone with it in place", async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [on('A', 2.9), on('B', 3.1), on('C', 0, 'rule_amount_date'), on('D', 0, 'user_confirmed')] })
    for (let i = 0; i < 2; i++) {
      enqueue({ data: [] })
      enqueue({ data: null })
    }
    await releaseReversedLinks(supabase as never, COMPANY)
    expect(findCalls('skattekonto_transactions', 'in')).toEqual([
      ['journal_entry_id', ['B']],
      // Within the days only what the rule linked, should a person's row share the verifikat.
      ['journal_entry_id', ['C']],
      ['link_basis', ['rule_ocr_reference', 'rule_amount_date', 'rule_counterparty']],
    ])
  })

  it('leaves a row split over several verifikat to Koppla bort, which undoes the rest of it too', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue(dead('E', 'F'))
    enqueue({ data: [{ journal_entry_id: 'E' }] })
    enqueue({ data: null })
    await releaseReversedLinks(supabase as never, COMPANY)
    expect(findCalls('account_reconciliation_settlements', 'eq')).toEqual([['company_id', COMPANY]])
    expect(findCalls('account_reconciliation_settlements', 'is')).toEqual([['undone_at', null]])
    // A settlement on a bank account is no split of the row.
    expect(findCalls('account_reconciliation_settlements', 'in')).toContainEqual(['account_number', ['1630', '2012']])
    expect(findCalls('skattekonto_transactions', 'in')).toEqual([['journal_entry_id', ['F']]])
  })

  it('writes nothing when only splits are left, or when they cannot be read', async () => {
    for (const splits of [{ data: [{ journal_entry_id: 'E' }] }, { error: { message: 'boom' } }]) {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue(dead('E'))
      enqueue(splits)
      await expect(releaseReversedLinks(supabase as never, COMPANY)).resolves.toBeUndefined()
      expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
    }
  })

  it('writes nothing when every verifikat stands', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [] })
    await releaseReversedLinks(supabase as never, COMPANY)
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })

  it.each(['read', 'write'])('never throws when the %s fails', async (which) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue(which === 'read' ? { error: { message: 'boom' } } : dead('E'))
    enqueue({ data: [] })
    enqueue({ error: { message: 'boom' } })
    await expect(releaseReversedLinks(supabase as never, COMPANY)).resolves.toBeUndefined()
  })
})
