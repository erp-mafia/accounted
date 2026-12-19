import { describe, it, expect } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import {
  findCancelledEntryIds,
  findImportedStornoPairs,
  loadImportedStornoPairs,
  loadLiveSkattekontoEntries,
  type EntryForCancellation,
} from '../skattekonto-cancelled-entries'

function entry(
  id: string,
  voucher: number,
  date: string,
  lines: Array<[string, number, number]>,
  extra: Partial<EntryForCancellation> = {},
): EntryForCancellation {
  return {
    id,
    entry_date: date,
    status: 'posted',
    voucher_series: 'A',
    voucher_number: voucher,
    description: `Verifikat ${voucher}`,
    lines: lines.map(([account_number, debit_amount, credit_amount]) => ({
      account_number,
      debit_amount,
      credit_amount,
    })),
    ...extra,
  }
}

describe('findCancelledEntryIds', () => {
  it('flags an imported storno pair: same date, same accounts, opposite amounts (crm#128)', () => {
    const original = entry('a177', 177, '2026-07-13', [['1630', 0, 7704], ['2940', 7704, 0]])
    const storno = entry('a178', 178, '2026-07-13', [['1630', 7704, 0], ['2940', 0, 7704]])
    const real = entry('a157', 157, '2026-07-13', [['1630', 0, 12225], ['2710', 4521, 0], ['2731', 7704, 0]])
    expect(findCancelledEntryIds([real, storno, original])).toEqual(new Set(['a177', 'a178']))
  })

  it('flags a later correction that names the original voucher', () => {
    const original = entry('a177', 177, '2026-07-13', [['1630', 0, 7704], ['2940', 7704, 0]])
    const correction = entry('a190', 190, '2026-07-30', [['1630', 7704, 0], ['2940', 0, 7704]], {
      description: 'Korrigering av ver.nr. A177, Arbetsgivaravgift',
    })
    expect(findCancelledEntryIds([original, correction])).toEqual(new Set(['a177', 'a190']))
  })

  it('does not flag a payment and a later refund of the same amount (mirror without an anchor)', () => {
    const payment = entry('p', 10, '2026-03-01', [['1630', 5000, 0], ['1930', 0, 5000]])
    const refund = entry('r', 20, '2026-03-20', [['1630', 0, 5000], ['1930', 5000, 0]], {
      description: 'Utbetalning från skattekontot',
    })
    expect(findCancelledEntryIds([payment, refund]).size).toBe(0)
  })

  it('does not treat a voucher number that is only a prefix of another as a reference', () => {
    const original = entry('a17', 17, '2026-03-01', [['1630', 0, 100], ['2940', 100, 0]])
    const other = entry('x', 30, '2026-03-05', [['1630', 100, 0], ['2940', 0, 100]], {
      description: 'Se A170',
    })
    expect(findCancelledEntryIds([original, other]).size).toBe(0)
  })

  it('reads the voucher the way it is shown: a row without a series is A, a lowercase series matches', () => {
    const legacy = entry('a177', 177, '2026-07-13', [['1630', 0, 7704], ['2940', 7704, 0]], { voucher_series: null })
    const correction = entry('a190', 190, '2026-07-30', [['1630', 7704, 0], ['2940', 0, 7704]], {
      description: 'Korrigering av ver.nr. A177',
    })
    expect(findCancelledEntryIds([legacy, correction])).toEqual(new Set(['a177', 'a190']))

    // An imported text from a system without series names the bare number.
    const imported = entry('n12', 12, '2026-07-13', [['1630', 0, 500], ['2940', 500, 0]], { voucher_series: null })
    const importedFix = entry('n20', 20, '2026-07-30', [['1630', 500, 0], ['2940', 0, 500]], { description: 'Makulering av 12' })
    expect(findCancelledEntryIds([imported, importedFix])).toEqual(new Set(['n12', 'n20']))

    const lower = entry('b5', 5, '2026-07-13', [['1630', 0, 100], ['2940', 100, 0]], { voucher_series: 'b' })
    const lowerFix = entry('b9', 9, '2026-07-30', [['1630', 100, 0], ['2940', 0, 100]], { description: 'Rättar B5' })
    expect(findCancelledEntryIds([lower, lowerFix])).toEqual(new Set(['b5', 'b9']))
  })

  it('flags in-app storno by its markers and pairs one to one', () => {
    const reversed = entry('orig', 1, '2026-01-10', [['1630', 0, 300], ['2710', 300, 0]], {
      status: 'reversed',
      reversed_by_id: 'st',
    })
    const stornoEntry = entry('st', 2, '2026-01-20', [['1630', 300, 0], ['2710', 0, 300]], {
      reverses_id: 'orig',
    })
    const twinA = entry('t1', 3, '2026-02-12', [['1630', 0, 900], ['2731', 900, 0]])
    const twinB = entry('t2', 4, '2026-02-12', [['1630', 0, 900], ['2731', 900, 0]])
    const twinStorno = entry('t3', 5, '2026-02-12', [['1630', 900, 0], ['2731', 0, 900]])
    const result = findCancelledEntryIds([reversed, stornoEntry, twinA, twinB, twinStorno])
    expect(result.has('orig')).toBe(true)
    expect(result.has('st')).toBe(true)
    expect(result.has('t3')).toBe(true)
    // Two identical bookings, one storno: exactly one of them is cancelled.
    expect(Number(result.has('t1')) + Number(result.has('t2'))).toBe(1)
  })
})

describe('findImportedStornoPairs', () => {
  it('returns the imported pairs only, as [earlier, later], never an in-app storno', () => {
    const original = entry('v290', 290, '2025-08-19', [['1630', 0, 65484], ['2650', 65484, 0]])
    const annulment = entry('v463', 463, '2025-08-19', [['1630', 65484, 0], ['2650', 0, 65484]], {
      description: 'Annullering av A290: Momsdebitering - Skatteverket',
    })
    const reversed = entry('orig', 1, '2025-08-19', [['1630', 0, 300], ['2710', 300, 0]], {
      status: 'reversed',
      reversed_by_id: 'st',
    })
    const stornoEntry = entry('st', 2, '2025-08-19', [['1630', 300, 0], ['2710', 0, 300]], { reverses_id: 'orig' })
    expect(findImportedStornoPairs([annulment, stornoEntry, original, reversed])).toEqual([['v290', 'v463']])
  })
})

describe('loadLiveSkattekontoEntries', () => {
  const A177 = entry('a177', 177, '2026-07-13', [['1630', 0, 7704], ['2940', 7704, 0]])
  const A178 = entry('a178', 178, '2026-07-13', [['1630', 7704, 0], ['2940', 0, 7704]])
  const DRAFT = entry('draft', 0, '2026-07-20', [['1630', 500, 0], ['1930', 0, 500]], { status: 'draft' })
  const FUNCTION = 'rpc:get_entries_with_account_lines'

  /** PostgREST's answers about `entries`: heads by status, lines on the account, then every line. */
  function paged(entries: EntryForCancellation[]) {
    const lines = entries.flatMap((e) => e.lines.map((l, i) => ({ id: `${e.id}-${i}`, journal_entry_id: e.id, ...l })))
    return {
      journal_entries: (calls: { method: string; args: unknown[] }[]) => {
        const statuses = calls.find((c) => c.method === 'in' && c.args[0] === 'status')?.args[1] as string[]
        return { data: entries.filter((e) => statuses.includes(e.status)) }
      },
      journal_entry_lines: (calls: { method: string; args: unknown[] }[]) => {
        const ids = calls.find((c) => c.method === 'in')?.args[1] as string[]
        const account = calls.find((c) => c.method === 'eq' && c.args[0] === 'account_number')?.args[1]
        return { data: lines.filter((l) => ids.includes(l.journal_entry_id) && (!account || l.account_number === account)) }
      },
    }
  }
  const load = (supabase: unknown) =>
    loadLiveSkattekontoEntries(supabase as never, 'company-1', '2026-06-29', '2026-07-27', '1630')

  it('reads the drafts, then asks for the booked verifikat on the account around the window', async () => {
    const { supabase, findCall, findCalls } = createTableMockSupabase({ ...paged([DRAFT]), [FUNCTION]: { data: [A177, A178] } })

    const entries = await load(supabase)

    expect(entries.map((e) => e.id)).toEqual(['draft', 'a177', 'a178'])
    expect(entries.every((e) => e.lines.length === 2)).toBe(true)
    expect(findCall(FUNCTION, 'rpc')).toEqual([
      {
        p_company_id: 'company-1',
        p_start: '2026-05-29',
        p_end: '2026-08-27',
        p_accounts: ['1630'],
        p_statuses: ['posted', 'reversed'],
        p_all_lines: true,
      },
    ])
    expect(findCalls('journal_entries', 'eq')).toEqual([['company_id', 'company-1']])
    expect(findCalls('journal_entries', 'in')).toEqual([['status', ['draft']]])
    expect(findCalls('journal_entries', 'gte')).toEqual([['entry_date', '2026-05-29']])
    expect(findCalls('journal_entries', 'lte')).toEqual([['entry_date', '2026-08-27']])
  })

  // The first of the two reads still sees a draft. Before the second it is ...
  it.each([
    { become: 'posted', live: [['a177', 'posted']] },
    { become: 'reversed', live: [] },
  ])('has the last word of a draft that is $become between the two reads', async ({ become, live }) => {
    let reads = 0
    const { supabase } = createTableMockSupabase({
      journal_entries: () => ({ data: reads++ === 0 ? [{ ...A177, status: 'draft' }] : [] }),
      journal_entry_lines: paged([A177]).journal_entry_lines,
      [FUNCTION]: () => ({ data: reads++ === 0 ? [] : [{ ...A177, status: become }] }),
    })
    expect((await load(supabase)).map((e) => [e.id, e.status])).toEqual(live)
  })

  it('leaves out a reversed verifikat, and keeps the storno that names it for the storno check', async () => {
    const reversed = entry('orig', 1, '2026-07-10', [['1630', 0, 300], ['2710', 300, 0]], { status: 'reversed' })
    const storno = entry('st', 2, '2026-07-10', [['1630', 300, 0], ['2710', 0, 300]], { reverses_id: 'orig' })
    const { supabase } = createTableMockSupabase({ ...paged([]), [FUNCTION]: { data: [reversed, storno] } })
    const entries = await load(supabase)
    expect(entries.map((e) => e.id)).toEqual(['st'])
    expect(findCancelledEntryIds(entries)).toEqual(new Set(['st']))
  })

  it.each([
    { why: 'the database does not have the function yet', error: { code: 'PGRST202', message: 'Could not find the function' } },
    { why: 'the connection drops', error: { code: '', message: 'TypeError: fetch failed' } },
    { why: 'the call times out', error: { code: '57014', message: 'canceling statement due to statement timeout' } },
  ])('pages the booked verifikat when $why', async ({ error }) => {
    const reversed = entry('orig', 1, '2026-07-10', [['1630', 0, 300], ['2710', 300, 0]], { status: 'reversed' })
    const { supabase } = createTableMockSupabase({ ...paged([A177, A178, DRAFT, reversed]), [FUNCTION]: { error } })
    const entries = await load(supabase)
    expect(entries.map((e) => [e.id, e.status, e.lines.length])).toEqual([
      ['draft', 'draft', 2],
      ['a177', 'posted', 2],
      ['a178', 'posted', 2],
    ])
  })

  it('throws when the verifikat cannot be read either way, or the drafts cannot', async () => {
    const timeout = { error: { code: '57014', message: 'canceling statement due to statement timeout' } }
    let reads = 0
    const posted = createTableMockSupabase({ journal_entries: () => (reads++ === 0 ? { data: [] } : timeout), [FUNCTION]: timeout })
    await expect(load(posted.supabase)).rejects.toThrow('statement timeout')
    expect(reads).toBe(2)
    const drafts = createTableMockSupabase({ [FUNCTION]: { data: [A177] }, journal_entries: timeout })
    await expect(load(drafts.supabase)).rejects.toThrow('statement timeout')
  })

  it('is what the imported storno pairs are found among', async () => {
    const { supabase } = createTableMockSupabase({ ...paged([DRAFT]), [FUNCTION]: { data: [A177, A178] } })
    const pairs = await loadImportedStornoPairs(supabase as never, 'company-1', '2026-06-29', '2026-07-27', '1630')
    expect(pairs).toEqual([['a177', 'a178']])
  })
})
