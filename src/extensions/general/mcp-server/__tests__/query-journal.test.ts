/**
 * Unit tests for gnubok_query_journal.
 *
 * Verifies tool registration, the post-fetch amount filter, the full-match
 * aggregate pass (totals/groups over ALL matching lines via the two-step
 * entry-lines fetch, totals_scope='full_match'), and the free-text path,
 * which runs the same two-step fetch once per leg (entry description, line
 * description) instead of a `journal_entries!inner` embed. The supabase
 * query-builder chain is exercised by the live MCP smoke test; here we
 * check the filters sent and the result-shape pipeline.
 */
import { describe, it, expect, vi } from 'vitest'
import { tools } from '../server'
import { TOOL_SCOPE_MAP } from '@/lib/auth/api-keys'
import { getStructuredError } from '@/lib/errors/get-structured-error'

describe('gnubok_query_journal: registration', () => {
  it('is registered and read-only', () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')
    expect(tool).toBeDefined()
    expect(tool?.annotations.readOnlyHint).toBe(true)
    expect(tool?.annotations.destructiveHint).toBe(false)
  })

  it('declares the expected output fields', () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const schema = tool.outputSchema as { required?: string[]; properties?: Record<string, unknown> }
    expect(schema.required).toContain('lines')
    expect(schema.required).toContain('totals')
    expect(schema.required).toContain('total_lines')
    expect(schema.required).toContain('totals_scope')
    expect(schema.properties?.groups).toBeDefined()
  })

  it('is mapped to reports:read scope', () => {
    expect(TOOL_SCOPE_MAP.gnubok_query_journal).toBe('reports:read')
  })
})

/**
 * Build a minimal supabase mock that returns a fixed line set when the chain
 * is awaited. Uses a chainable proxy whose every method returns itself, with
 * the terminal awaitable resolving to { data, error, count }. Every .from()
 * call sees the SAME rows, so on the non-text path both the display query and
 * the fetchAllRows full-match aggregate pass read one identical match set.
 */
function makeChainMock(lines: unknown[], count: number) {
  const result = { data: lines, error: null, count }
  const buildChain = (): unknown => {
    return new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => resolve(result)
          }
          return () => buildChain()
        },
      },
    )
  }
  return {
    from: vi.fn().mockImplementation(() => buildChain()),
  } as never
}

/**
 * Mock for the NON-text path, which uses the two-step entry-lines fetch
 * (lib/bookkeeping/entry-lines.ts): journal_entries is queried first, then
 * journal_entry_lines by parent id, and the parent is reattached under
 * `journal_entries`. Both steps page with `.order('id').range(from, to)`, so
 * `.range()` is the terminal and one short page ends the paging loop.
 *
 * Fixtures stay embed-shaped (a line with its `journal_entries` parent); the
 * mock splits them into the two row sets the helper actually fetches, so the
 * value the tool sees is byte-identical to the old embed result.
 *
 * `periods` are the company's fiscal_periods rows, read by the totals_note
 * check when the match set holds an opening_balance verifikat;
 * `periodError` makes that read fail.
 */
function makeEntryLinesMock(
  rows: Array<Record<string, unknown>>,
  opts: { periods?: Array<{ period_start: string }>; periodError?: boolean } = {},
) {
  const tables: string[] = []
  const entries = [
    ...new Map(
      rows.map((r) => {
        const e = r.journal_entries as { id: string }
        return [e.id, e]
      }),
    ).values(),
  ]
  const bareLines = rows.map((r) => {
    const { journal_entries: parent, ...line } = r
    return { ...line, journal_entry_id: (parent as { id: string }).id }
  })

  const chain = (data: unknown[]): unknown =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) =>
              resolve({ data, error: null, count: data.length })
          }
          if (prop === 'range') return () => ({ data, error: null, count: data.length })
          return () => chain(data)
        },
      },
    )

  const failing = (): unknown =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) =>
              resolve({ data: null, error: { message: 'boom' }, count: null })
          }
          return () => failing()
        },
      },
    )

  const supabase = {
    from: vi.fn().mockImplementation((table: string) => {
      tables.push(table)
      if (table === 'fiscal_periods') return opts.periodError ? failing() : chain(opts.periods ?? [])
      return chain(table === 'journal_entries' ? entries : bareLines)
    }),
  } as never

  return { supabase, tables }
}

type FakeFilter = { op: string; column: string; value: unknown }
type FakeQuery = { table: string; filters: FakeFilter[] }

/** Translate a LIKE pattern (with `\`-escaped `%`, `_`, `\`) into a regex. */
function likeToRegex(pattern: string): RegExp {
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\' && i + 1 < pattern.length) {
      re += escapeRe(pattern[++i])
    } else if (ch === '%') {
      re += '.*'
    } else if (ch === '_') {
      re += '.'
    } else {
      re += escapeRe(ch)
    }
  }
  return new RegExp(`^${re}$`, 'is')
}

/**
 * Filter-aware fake for the free-text path. Both text legs run the two-step
 * entry-lines fetch (journal_entries first, then journal_entry_lines by
 * parent id) with the .ilike() on the entry side (leg A: description) or
 * the line side (leg B: line_description). The legs run in parallel, so
 * .from() call ORDER is not something a test should pin; instead this fake
 * evaluates the recorded filters (eq/in/gte/lte/ilike) against embed-shaped
 * fixtures like a tiny PostgREST, and records every query (table + filters)
 * so tests can assert on scoping and on what was sent.
 *
 * `failLinesWith` makes every journal_entry_lines page fail with that raw
 * message (the helper re-throws it as a plain Error), for the error-path
 * tests.
 */
function makeTwoStepTextMock(
  rows: Array<Record<string, unknown>>,
  opts: { failLinesWith?: string } = {},
) {
  const entries = [
    ...new Map(
      rows.map((r) => {
        const e = r.journal_entries as { id: string }
        return [e.id, e as Record<string, unknown>]
      }),
    ).values(),
  ]
  const bareLines = rows.map((r) => {
    const { journal_entries: parent, ...line } = r
    return { ...line, journal_entry_id: (parent as { id: string }).id } as Record<string, unknown>
  })
  const queries: FakeQuery[] = []

  const passes = (row: Record<string, unknown>, f: FakeFilter): boolean => {
    // Columns the fixture does not carry (company_id, status defaults, ...)
    // are unconstrained: the tests that care assert on the recorded filters.
    if (!(f.column in row)) return true
    const v = row[f.column]
    switch (f.op) {
      case 'eq':
        return v === f.value
      case 'in':
        return (f.value as unknown[]).includes(v)
      case 'gte':
        return typeof v === typeof f.value && (v as string | number) >= (f.value as string | number)
      case 'lte':
        return typeof v === typeof f.value && (v as string | number) <= (f.value as string | number)
      case 'ilike':
        return typeof v === 'string' && likeToRegex(f.value as string).test(v)
      default:
        return true
    }
  }

  const chain = (query: FakeQuery, data: Record<string, unknown>[]): unknown => {
    const evaluate = () => {
      if (query.table === 'journal_entry_lines' && opts.failLinesWith) {
        return { data: null, error: { message: opts.failLinesWith }, count: null }
      }
      const out = data.filter((row) => query.filters.every((f) => passes(row, f)))
      return { data: out, error: null, count: out.length }
    }
    return new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => resolve(evaluate())
          }
          if (prop === 'range') return () => evaluate()
          if (prop === 'eq' || prop === 'in' || prop === 'gte' || prop === 'lte' || prop === 'ilike' || prop === 'contains') {
            return (column: string, value: unknown) => {
              query.filters.push({ op: prop, column, value })
              return chain(query, data)
            }
          }
          return () => chain(query, data)
        },
      },
    )
  }

  const supabase = {
    from: vi.fn().mockImplementation((table: string) => {
      const query: FakeQuery = { table, filters: [] }
      queries.push(query)
      return chain(query, table === 'journal_entries' ? entries : bareLines)
    }),
  } as never

  const ilikeCalls = () =>
    queries.flatMap((q) =>
      q.filters
        .filter((f) => f.op === 'ilike')
        .map((f) => ({ table: q.table, column: f.column, pattern: f.value as string })),
    )
  const entryQueries = () => queries.filter((q) => q.table === 'journal_entries')
  const lineQueries = () => queries.filter((q) => q.table === 'journal_entry_lines')

  return { supabase, queries, ilikeCalls, entryQueries, lineQueries }
}

/** Build a LineRow fixture inline: keeps the per-test data dense and readable. */
function makeLineRow(opts: {
  id: string
  account_number?: string
  debit_amount?: number
  credit_amount?: number
  line_description?: string | null
  entry_description?: string
  entry_notes?: string | null
  voucher_number?: number
  entry_date?: string
  entry_status?: string
}) {
  return {
    id: opts.id,
    account_number: opts.account_number ?? '4010',
    debit_amount: opts.debit_amount ?? 1000,
    credit_amount: opts.credit_amount ?? 0,
    currency: 'SEK',
    line_description: opts.line_description ?? null,
    project: null,
    cost_center: null,
    sort_order: 0,
    journal_entries: {
      id: `e-${opts.id}`,
      voucher_number: opts.voucher_number ?? 1,
      voucher_series: 'A',
      entry_date: opts.entry_date ?? '2026-03-15',
      description: opts.entry_description ?? '',
      notes: opts.entry_notes ?? null,
      source_type: 'bank_transaction',
      status: opts.entry_status ?? 'posted',
    },
  }
}

describe('gnubok_query_journal: entry notes (verifikat-anteckningar)', () => {
  it('surfaces journal_entries.notes as entry_notes on every returned line', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const rows = [
      makeLineRow({ id: 'l1', entry_notes: 'Avser Q1-hyran, se mail 12/3' }),
      makeLineRow({ id: 'l2' }),
    ]
    const { supabase, tables } = makeEntryLinesMock(rows)

    const result = (await tool.execute(
      { accounts: ['4010'] },
      'company-1', 'user-1', supabase,
    )) as { lines: Array<{ line_id: string; entry_notes: string | null }> }

    // The parent entry is reattached under the same key the old embed used,
    // so every mapped field still resolves.
    expect(tables).toEqual(['journal_entries', 'journal_entry_lines'])
    expect(result.lines.find((l) => l.line_id === 'l1')?.entry_notes).toBe(
      'Avser Q1-hyran, se mail 12/3',
    )
    expect(result.lines.find((l) => l.line_id === 'l2')?.entry_notes).toBeNull()
  })
})

describe('gnubok_query_journal: execute', () => {
  it('applies amount_min filter and computes totals on the filtered set', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const lines = [
      // Line 1: large debit: should pass amount_min: 1000
      {
        id: 'l1', account_number: '4010',
        debit_amount: 5000, credit_amount: 0,
        currency: 'SEK', line_description: 'Hyra', project: null, cost_center: null, sort_order: 0,
        journal_entries: {
          id: 'e1', voucher_number: 1, voucher_series: 'A',
          entry_date: '2026-03-15', description: 'Marshyra',
          source_type: 'supplier_invoice', status: 'posted',
        },
      },
      // Line 2: small debit: should fail amount_min: 1000
      {
        id: 'l2', account_number: '4010',
        debit_amount: 50, credit_amount: 0,
        currency: 'SEK', line_description: 'Småinköp', project: null, cost_center: null, sort_order: 0,
        journal_entries: {
          id: 'e2', voucher_number: 2, voucher_series: 'A',
          entry_date: '2026-03-16', description: 'Reseutlägg',
          source_type: 'bank_transaction', status: 'posted',
        },
      },
    ]
    const { supabase } = makeEntryLinesMock(lines)

    const result = (await tool.execute(
      { account_from: '4000', account_to: '4999', amount_min: 1000, limit: 100 },
      'company-1',
      'user-1',
      supabase,
    )) as {
      lines: { line_id: string }[]
      totals: { debit: number; credit: number; net: number }
      totals_scope: string
      truncated: boolean
      total_lines: number
      returned_lines: number
      db_matched_pre_amount_filter: number | null
    }

    // amount_min: 1000 should filter out the 50-line
    expect(result.returned_lines).toBe(1)
    expect(result.lines[0].line_id).toBe('l1')
    expect(result.totals.debit).toBe(5000)
    expect(result.totals.credit).toBe(0)
    expect(result.totals.net).toBe(5000)
    // Non-text path: totals come from the full-match aggregate pass.
    expect(result.totals_scope).toBe('full_match')
    expect(result.total_lines).toBe(1)
    expect(result.db_matched_pre_amount_filter).toBe(2)
  })

  it('caps accounts list at 50', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const supabase = makeChainMock([], 0)
    const accounts = Array.from({ length: 51 }, (_, i) => String(1000 + i))

    await expect(
      tool.execute({ accounts }, 'company-1', 'user-1', supabase),
    ).rejects.toThrow(/capped at 50/)
  })

  it('marks truncated=true and computes totals over the FULL match set when the slice is capped', async () => {
    // Regression for the slice-totals bug: the returned lines are capped at
    // `limit`, but totals/total_lines must cover ALL matching lines
    // (totals_scope='full_match'). One two-step fetch feeds both: the full
    // match set is sorted and sliced in JS for the display window.
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const fullMatchSet = [
      makeLineRow({ id: 'l1', account_number: '1930', debit_amount: 100 }),
      makeLineRow({ id: 'l2', account_number: '1930', debit_amount: 200 }),
      makeLineRow({ id: 'l3', account_number: '1930', debit_amount: 300 }),
    ]

    const { supabase, tables } = makeEntryLinesMock(fullMatchSet)

    const result = (await tool.execute(
      { accounts: ['1930'], limit: 1 },
      'company-1',
      'user-1',
      supabase,
    )) as {
      truncated: boolean
      total_lines: number
      returned_lines: number
      totals: { debit: number; credit: number; net: number }
      totals_scope: string
    }

    // Entry side first, then the lines: no query starts on
    // journal_entry_lines with the tenant scope hidden in an embed.
    expect(tables).toEqual(['journal_entries', 'journal_entry_lines'])
    expect(result.truncated).toBe(true)
    expect(result.total_lines).toBe(3)
    expect(result.returned_lines).toBe(1)
    expect(result.totals).toEqual({ debit: 600, credit: 0, net: 600 })
    expect(result.totals_scope).toBe('full_match')
  })

  it('rejects group_by + group_by_dimension together', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const supabase = makeChainMock([], 0)

    await expect(
      tool.execute(
        { group_by: 'account_number', group_by_dimension: '6' },
        'company-1',
        'user-1',
        supabase,
      ),
    ).rejects.toThrow(/either group_by or group_by_dimension/)
  })

  it('group_by buckets the full match set and sorts by |net| descending', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const rows = [
      makeLineRow({ id: 'l1', account_number: '4010', debit_amount: 100 }),
      makeLineRow({ id: 'l2', account_number: '4010', debit_amount: 50 }),
      makeLineRow({ id: 'l3', account_number: '5010', debit_amount: 0, credit_amount: 30 }),
    ]
    // One two-step fetch feeds both the display slice and the aggregate.
    const { supabase } = makeEntryLinesMock(rows)

    const result = (await tool.execute(
      { group_by: 'account_number', limit: 100 },
      'company-1',
      'user-1',
      supabase,
    )) as {
      groups: Array<{ key: string; debit: number; credit: number; net: number; line_count: number }>
      totals_scope: string
      applied_filters: { group_by: string | null; group_by_dimension: string | null }
    }

    expect(result.totals_scope).toBe('full_match')
    expect(result.groups).toEqual([
      { key: '4010', debit: 150, credit: 0, net: 150, line_count: 2 },
      { key: '5010', debit: 0, credit: 30, net: -30, line_count: 1 },
    ])
    expect(result.applied_filters.group_by).toBe('account_number')
    expect(result.applied_filters.group_by_dimension).toBeNull()
  })

  it('group_by_dimension buckets by the dimensions jsonb with an untagged fallback', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const rows = [
      { ...makeLineRow({ id: 'l1', account_number: '4010', debit_amount: 100 }), dimensions: { '6': 'P001' } },
      { ...makeLineRow({ id: 'l2', account_number: '4011', debit_amount: 50 }), dimensions: { '6': 'P001', '1': 'KS01' } },
      { ...makeLineRow({ id: 'l3', account_number: '5010', debit_amount: 0, credit_amount: 30 }), dimensions: null },
    ]
    const { supabase } = makeEntryLinesMock(rows)

    const result = (await tool.execute(
      { group_by_dimension: '6', limit: 100 },
      'company-1',
      'user-1',
      supabase,
    )) as {
      groups: Array<{ key: string; debit: number; credit: number; net: number; line_count: number }>
      totals_scope: string
      applied_filters: { group_by: string | null; group_by_dimension: string | null }
    }

    expect(result.totals_scope).toBe('full_match')
    expect(result.groups).toEqual([
      { key: 'P001', debit: 150, credit: 0, net: 150, line_count: 2 },
      { key: '(utan dimension)', debit: 0, credit: 30, net: -30, line_count: 1 },
    ])
    expect(result.applied_filters.group_by_dimension).toBe('6')
  })

  it('include_dimensions returns each line\'s bag with an empty-object fallback', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const rows = [
      { ...makeLineRow({ id: 'l1', account_number: '4010', debit_amount: 100 }), dimensions: { '6': 'P001' } },
      { ...makeLineRow({ id: 'l2', account_number: '5010', debit_amount: 50 }), dimensions: null },
    ]
    const { supabase } = makeEntryLinesMock(rows)

    const result = (await tool.execute(
      { include_dimensions: true, limit: 100 },
      'company-1',
      'user-1',
      supabase,
    )) as { lines: Array<{ line_id: string; dimensions?: Record<string, string> }> }

    const byId = new Map(result.lines.map((l) => [l.line_id, l]))
    expect(byId.get('l1')?.dimensions).toEqual({ '6': 'P001' })
    expect(byId.get('l2')?.dimensions).toEqual({})
  })

  it('omits the dimensions key from lines by default (width guard)', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const rows = [
      { ...makeLineRow({ id: 'l1', account_number: '4010', debit_amount: 100 }), dimensions: { '6': 'P001' } },
    ]
    const { supabase } = makeEntryLinesMock(rows)

    const result = (await tool.execute(
      { limit: 100 },
      'company-1',
      'user-1',
      supabase,
    )) as { lines: Array<Record<string, unknown>> }

    expect(result.lines[0]).not.toHaveProperty('dimensions')
  })

  it('applies the dimensions bag filter via jsonb containment and echoes it', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    // Table-aware chain mock recording .contains calls: company_settings
    // (resolver, dimensions disabled → free-text passthrough), then the
    // two-step entry-lines fetch.
    const containsCalls: Array<{ column: string; value: unknown }> = []
    const row = { ...makeLineRow({ id: 'l1', debit_amount: 100 }), dimensions: { '6': 'P001' } }
    const entryParent = row.journal_entries
    const bareLine = { ...row, journal_entries: undefined, journal_entry_id: entryParent.id }
    const chain = (data: unknown): unknown =>
      new Proxy(
        {},
        {
          get(_t, prop) {
            if (prop === 'then') {
              return (resolve: (v: unknown) => void) =>
                resolve({ data, error: null, count: Array.isArray(data) ? data.length : null })
            }
            if (prop === 'range') return () => ({ data, error: null, count: Array.isArray(data) ? data.length : null })
            if (prop === 'contains') {
              return (column: string, value: unknown) => {
                containsCalls.push({ column, value })
                return chain(data)
              }
            }
            return () => chain(data)
          },
        },
      )
    const supabase = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'company_settings') return chain({ dimensions_enabled: false })
        if (table === 'journal_entries') return chain([entryParent])
        return chain([bareLine])
      }),
    } as never

    const result = (await tool.execute(
      { dimensions: { '6': 'P001' }, limit: 100 },
      'company-1',
      'user-1',
      supabase,
    )) as {
      dimension_filter?: Record<string, string>
      applied_filters: { dimensions: Record<string, string> | null }
      lines: Array<{ line_id: string }>
    }

    expect(containsCalls).toContainEqual({ column: 'dimensions', value: { '6': 'P001' } })
    expect(result.dimension_filter).toEqual({ '6': 'P001' })
    expect(result.applied_filters.dimensions).toEqual({ '6': 'P001' })
    expect(result.lines).toHaveLength(1)
  })

  it('rejects a non-numeric group_by_dimension', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const supabase = makeChainMock([], 0)

    await expect(
      tool.execute({ group_by_dimension: 'projekt' }, 'company-1', 'user-1', supabase),
    ).rejects.toThrow(/positive SIE dimension number/)
  })
})

describe('gnubok_query_journal: amount filter vs limit', () => {
  it('applies the amount filter before the display slice so `limit` returns matching lines', async () => {
    // Old behaviour sliced the first `limit` rows and THEN dropped the ones
    // failing amount_min, so limit=1 could return zero lines while matches
    // existed. Now the full match set is filtered first.
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const rows = [
      makeLineRow({ id: 'l1', debit_amount: 50, voucher_number: 3 }),
      makeLineRow({ id: 'l2', debit_amount: 5000, voucher_number: 2 }),
      makeLineRow({ id: 'l3', debit_amount: 6000, voucher_number: 1 }),
    ]
    const { supabase } = makeEntryLinesMock(rows)

    const result = (await tool.execute(
      { amount_min: 1000, limit: 1 },
      'company-1',
      'user-1',
      supabase,
    )) as {
      lines: Array<{ line_id: string }>
      returned_lines: number
      total_lines: number
      truncated: boolean
      db_matched_pre_amount_filter: number | null
    }

    expect(result.returned_lines).toBe(1)
    expect(result.lines[0].line_id).toBe('l2')
    expect(result.total_lines).toBe(2)
    expect(result.truncated).toBe(true)
    expect(result.db_matched_pre_amount_filter).toBe(3)
  })
})

describe('gnubok_query_journal: free-text search', () => {
  it('merges results from the entry-description leg and the line-description leg', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const byLineHit = makeLineRow({
      id: 'L1',
      line_description: 'GOOGLE*CLOUD EMEA',
      entry_description: 'Bank kostnad',
      entry_date: '2026-05-10',
      voucher_number: 42,
    })
    const byEntryHit = makeLineRow({
      id: 'L2',
      line_description: null,
      entry_description: 'Google Workspace månadsavgift',
      entry_date: '2026-05-12',
      voucher_number: 43,
    })
    const noise = makeLineRow({
      id: 'L3',
      line_description: 'Hyra maj',
      entry_description: 'Lokalhyra',
      entry_date: '2026-05-01',
      voucher_number: 40,
    })

    const { supabase, entryQueries, lineQueries } = makeTwoStepTextMock([byLineHit, byEntryHit, noise])

    const result = (await tool.execute(
      { text: 'Google', limit: 50 },
      'company-1',
      'user-1',
      supabase,
    )) as { lines: Array<{ line_id: string }>; returned_lines: number; total_lines: number; totals_scope: string }

    // Two legs, each a two-step fetch: two entry-side queries, and one line
    // chunk per leg (both legs found at least one entry in scope).
    expect(entryQueries()).toHaveLength(2)
    expect(lineQueries()).toHaveLength(2)
    expect(result.returned_lines).toBe(2)
    expect(result.total_lines).toBe(2)
    // Newest first.
    expect(result.lines.map((l) => l.line_id)).toEqual(['L2', 'L1'])
    // Free-text search now aggregates the full match set like every other path.
    expect(result.totals_scope).toBe('full_match')
  })

  it('deduplicates a line hit by both legs', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const dupHit = makeLineRow({
      id: 'LDUP',
      line_description: 'Google Cloud',
      entry_description: 'Google Cloud invoice',
      entry_date: '2026-05-15',
      voucher_number: 100,
    })

    const { supabase } = makeTwoStepTextMock([dupHit])

    const result = (await tool.execute(
      { text: 'Google', limit: 50 },
      'company-1',
      'user-1',
      supabase,
    )) as { lines: Array<{ line_id: string }>; returned_lines: number; total_lines: number; truncated: boolean }

    expect(result.returned_lines).toBe(1)
    expect(result.total_lines).toBe(1)
    expect(result.truncated).toBe(false)
    expect(result.lines[0].line_id).toBe('LDUP')
  })

  it('never queries journal_entry_lines through a journal_entries embed', async () => {
    // The `journal_entries!inner(...)` embed compiled to a correlated LATERAL
    // join over every tenant's lines (statement timeouts in production).
    // Both legs must drive from journal_entries and hit lines by parent id.
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const { supabase, queries, lineQueries } = makeTwoStepTextMock([
      makeLineRow({ id: 'L1', line_description: 'Google Cloud' }),
    ])
    const selects: string[] = []
    const originalFrom = (supabase as { from: (t: string) => unknown }).from
    ;(supabase as { from: unknown }).from = vi.fn().mockImplementation((table: string) => {
      const chain = originalFrom(table) as Record<string, (...a: unknown[]) => unknown>
      return new Proxy(chain, {
        get(target, prop) {
          if (prop === 'select') {
            return (cols: string) => {
              selects.push(cols)
              return target.select(cols)
            }
          }
          return target[prop as string]
        },
      })
    })

    await tool.execute({ text: 'Google', limit: 50 }, 'company-1', 'user-1', supabase)

    expect(queries.length).toBeGreaterThan(0)
    expect(selects.length).toBe(queries.length)
    expect(selects.some((s) => s.includes('journal_entries!inner'))).toBe(false)
    for (const q of lineQueries()) {
      expect(q.filters.some((f) => f.op === 'in' && f.column === 'journal_entry_id')).toBe(true)
    }
  })

  it('issues .ilike on journal_entries.description (entry side) and journal_entry_lines.line_description (line side) with the escaped pattern', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const { supabase, ilikeCalls } = makeTwoStepTextMock([
      makeLineRow({ id: 'L1', line_description: 'x', entry_description: 'y' }),
    ])

    await tool.execute({ text: 'Google', limit: 50 }, 'company-1', 'user-1', supabase)

    const calls = ilikeCalls()
    expect(calls.filter((c) => c.table === 'journal_entries' && c.column === 'description')).toHaveLength(1)
    expect(calls.filter((c) => c.table === 'journal_entry_lines' && c.column === 'line_description')).toHaveLength(1)
    expect(calls.every((c) => c.pattern === '%Google%')).toBe(true)
  })

  it('escapes LIKE wildcards (% and _) in the search pattern', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const { supabase, ilikeCalls } = makeTwoStepTextMock([
      makeLineRow({ id: 'L1', line_description: 'x', entry_description: 'y' }),
    ])

    await tool.execute({ text: '2_441%foo', limit: 50 }, 'company-1', 'user-1', supabase)

    // Both legs see the same escaped pattern.
    const patterns = new Set(ilikeCalls().map((c) => c.pattern))
    expect(patterns.size).toBe(1)
    expect([...patterns][0]).toBe('%2\\_441\\%foo%')
  })

  it('escapes a literal backslash so it does not swallow the next character', async () => {
    // `\` is LIKE's own escape character. Before this was handled, a search for
    // `a\b` reached Postgres as `%a\b%`, where `\b` means "literal b", so the
    // filter silently matched rows containing `ab` and missed the ones the user
    // actually asked for. Flagged by CodeQL as js/incomplete-sanitization.
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const { supabase, ilikeCalls } = makeTwoStepTextMock([
      makeLineRow({ id: 'L1', line_description: 'x', entry_description: 'y' }),
    ])

    await tool.execute({ text: 'a\\b', limit: 50 }, 'company-1', 'user-1', supabase)

    const patterns = new Set(ilikeCalls().map((c) => c.pattern))
    expect(patterns.size).toBe(1)
    expect([...patterns][0]).toBe('%a\\\\b%')
  })

  it('escapes backslash before the wildcard rules, not after', async () => {
    // Order matters: escaping `\` last would also double the backslashes the
    // % / _ rules just introduced, turning `50%` into `50\\%` (a literal
    // backslash followed by a wildcard) instead of `50\%` (a literal percent).
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const { supabase, ilikeCalls } = makeTwoStepTextMock([
      makeLineRow({ id: 'L1', line_description: 'x', entry_description: 'y' }),
    ])

    await tool.execute({ text: '50%', limit: 50 }, 'company-1', 'user-1', supabase)

    expect(ilikeCalls()[0].pattern).toBe('%50\\%%')
  })

  it('computes totals, total_lines and truncated over the FULL text match set', async () => {
    // The per-leg window (legLimit/legCapHit) is gone: both legs pull their
    // whole match set, so the text path reports exact counts and totals and
    // `truncated` is simply "more matches than returned".
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const rows = [
      makeLineRow({ id: 'L1', line_description: 'Google a', debit_amount: 100, entry_date: '2026-05-10', voucher_number: 4 }),
      makeLineRow({ id: 'L2', line_description: 'Google b', debit_amount: 200, entry_date: '2026-05-09', voucher_number: 3 }),
      makeLineRow({ id: 'L3', line_description: null, entry_description: 'Google c', debit_amount: 300, entry_date: '2026-05-08', voucher_number: 2 }),
      makeLineRow({ id: 'L4', line_description: null, entry_description: 'Google d', debit_amount: 400, entry_date: '2026-05-07', voucher_number: 1 }),
      makeLineRow({ id: 'L5', line_description: 'Hyra', entry_description: 'Hyra', debit_amount: 9999, entry_date: '2026-05-06', voucher_number: 0 }),
    ]
    const { supabase } = makeTwoStepTextMock(rows)

    const result = (await tool.execute(
      { text: 'Google', limit: 2 },
      'company-1',
      'user-1',
      supabase,
    )) as {
      lines: Array<{ line_id: string }>
      returned_lines: number
      total_lines: number
      truncated: boolean
      totals: { debit: number; credit: number; net: number }
      totals_scope: string
    }

    expect(result.returned_lines).toBe(2)
    expect(result.lines.map((l) => l.line_id)).toEqual(['L1', 'L2'])
    expect(result.total_lines).toBe(4)
    expect(result.truncated).toBe(true)
    expect(result.totals).toEqual({ debit: 1000, credit: 0, net: 1000 })
    expect(result.totals_scope).toBe('full_match')
  })

  it('scopes BOTH legs to the caller company_id on the entry side (tenant isolation)', async () => {
    // Defence-in-depth against a future refactor that drops
    // .eq('company_id', companyId) from one leg's entry query. RLS would
    // still block cross-tenant reads, but losing the app-level filter would
    // mean a wider scan than intended.
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const { supabase, entryQueries } = makeTwoStepTextMock([
      makeLineRow({ id: 'L1', line_description: 'Google' }),
    ])

    await tool.execute({ text: 'Google', limit: 50 }, 'company-xyz', 'user-1', supabase)

    const legs = entryQueries()
    expect(legs).toHaveLength(2)
    for (const leg of legs) {
      expect(
        leg.filters.some((f) => f.op === 'eq' && f.column === 'company_id' && f.value === 'company-xyz'),
      ).toBe(true)
    }
  })

  it('applies date_from/date_to on the entry side of both legs and excludes out-of-range matches', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const rows = [
      makeLineRow({ id: 'IN1', line_description: 'DLE Sverige', entry_date: '2026-03-15', voucher_number: 2 }),
      makeLineRow({ id: 'IN2', entry_description: 'DLE faktura', entry_date: '2026-03-20', voucher_number: 3 }),
      makeLineRow({ id: 'OUT1', line_description: 'DLE Sverige', entry_date: '2025-11-02', voucher_number: 1 }),
      makeLineRow({ id: 'OUT2', entry_description: 'DLE faktura', entry_date: '2026-07-01', voucher_number: 9 }),
    ]
    const { supabase, entryQueries } = makeTwoStepTextMock(rows)

    const result = (await tool.execute(
      { text: 'DLE', date_from: '2026-01-01', date_to: '2026-06-30', limit: 50 },
      'company-1',
      'user-1',
      supabase,
    )) as { lines: Array<{ line_id: string }>; total_lines: number }

    for (const leg of entryQueries()) {
      expect(leg.filters).toEqual(
        expect.arrayContaining([
          { op: 'gte', column: 'entry_date', value: '2026-01-01' },
          { op: 'lte', column: 'entry_date', value: '2026-06-30' },
        ]),
      )
    }
    expect(result.total_lines).toBe(2)
    expect(result.lines.map((l) => l.line_id).sort()).toEqual(['IN1', 'IN2'])
  })

  it('rejects text longer than 200 characters', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const { supabase } = makeTwoStepTextMock([])
    const oversized = 'x'.repeat(201)

    await expect(
      tool.execute({ text: oversized, limit: 50 }, 'company-1', 'user-1', supabase),
    ).rejects.toThrow(/200 characters or shorter/)
  })

  it('does not surface raw PostgREST error text on text-search failure', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const { supabase } = makeTwoStepTextMock(
      [makeLineRow({ id: 'L1', line_description: 'Google' })],
      { failLinesWith: 'relation "journal_entries" does not exist in schema "private_internal"' },
    )

    const thrown = await tool
      .execute({ text: 'Google', limit: 50 }, 'company-1', 'user-1', supabase)
      .then(() => null, (e: unknown) => e as Error & { code?: string })
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown!.message).toMatch(/Database error while running text search/)
    // The schema-leak text never reaches the caller, and a non-transient
    // failure carries no retry hint.
    expect(thrown!.message).not.toMatch(/private_internal/)
    expect(thrown!.code).toBeUndefined()
  })

  it('surfaces a statement timeout as a retryable TRANSIENT_ERROR instead of a generic failure', async () => {
    // Production symptom: SQLSTATE 57014 on the text legs reached the agent
    // as UNKNOWN_ERROR / "Något gick fel". The sanitised error must still
    // carry the transient code so the structured-error layer maps it to the
    // retryable envelope, and tell the agent how to narrow the query.
    const tool = tools.find((t) => t.name === 'gnubok_query_journal')!
    const { supabase } = makeTwoStepTextMock(
      [makeLineRow({ id: 'L1', line_description: 'Google' })],
      { failLinesWith: 'canceling statement due to statement timeout' },
    )

    const thrown = await tool
      .execute({ text: 'Google', limit: 50 }, 'company-1', 'user-1', supabase)
      .then(() => null, (e: unknown) => e as Error & { code?: string })
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown!.code).toBe('TRANSIENT_ERROR')
    expect(thrown!.message).toMatch(/Database error while running text search/)
    expect(thrown!.message).toMatch(/date_from\/date_to/)
    expect(thrown!.message).not.toMatch(/canceling statement/)

    const structured = getStructuredError(thrown)
    expect(structured.code).toBe('TRANSIENT_ERROR')
    expect(structured.retryable).toBe(true)
  })
})

/**
 * Hosts don't always enforce inputSchema, so `accounts` arrives as a bare
 * number or string in the wild. Before the normalizer, `accounts: 1630`
 * silently dropped the filter (a number has no `.length`) while
 * applied_filters still echoed it, and `accounts: "1630"` was spread into its
 * digits by `.in()`. Record every `.in()` call on journal_entry_lines so the
 * assertion is on the actual predicate, not just the echo.
 */
function makeRecordingEntryLinesMock() {
  const inCalls: Array<{ table: string; column: string; values: unknown }> = []
  // One parent entry so the two-step fetch actually issues the lines query
  // (fetchEntryLines short-circuits on zero entries); the lines page is empty.
  const rowsFor = (table: string) =>
    table === 'journal_entries'
      ? [{ id: 'je-1', entry_date: '2026-01-15', voucher_series: 'A', voucher_number: 1, status: 'posted' }]
      : []
  const chain = (table: string): unknown =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) =>
              resolve({ data: rowsFor(table), error: null, count: rowsFor(table).length })
          }
          if (prop === 'range') return () => ({ data: rowsFor(table), error: null, count: rowsFor(table).length })
          if (prop === 'in') {
            return (column: string, values: unknown) => {
              inCalls.push({ table, column, values })
              return chain(table)
            }
          }
          return () => chain(table)
        },
      },
    )
  const supabase = { from: vi.fn().mockImplementation((table: string) => chain(table)) } as never
  return { supabase, inCalls }
}

describe('gnubok_query_journal: accounts argument normalization', () => {
  const tool = () => tools.find((t) => t.name === 'gnubok_query_journal')!
  const lineAccountFilters = (calls: Array<{ table: string; column: string; values: unknown }>) =>
    calls.filter((c) => c.table === 'journal_entry_lines' && c.column === 'account_number')

  it('applies a bare number `accounts: 1630` as ["1630"] and echoes the normalized value', async () => {
    const { supabase, inCalls } = makeRecordingEntryLinesMock()
    const result = (await tool().execute(
      { accounts: 1630 },
      'company-1', 'user-1', supabase,
    )) as { applied_filters: { accounts: unknown } }

    const filters = lineAccountFilters(inCalls)
    expect(filters.length).toBeGreaterThan(0)
    for (const f of filters) expect(f.values).toEqual(['1630'])
    expect(result.applied_filters.accounts).toEqual(['1630'])
  })

  it('applies a bare string `accounts: "1630"` as ["1630"], not as its digits', async () => {
    const { supabase, inCalls } = makeRecordingEntryLinesMock()
    await tool().execute({ accounts: '1630' }, 'company-1', 'user-1', supabase)
    const filters = lineAccountFilters(inCalls)
    expect(filters.length).toBeGreaterThan(0)
    for (const f of filters) expect(f.values).toEqual(['1630'])
  })

  it('accepts a comma-separated string and integer array items', async () => {
    const { supabase, inCalls } = makeRecordingEntryLinesMock()
    await tool().execute({ accounts: '1930, 1940' }, 'company-1', 'user-1', supabase)
    expect(lineAccountFilters(inCalls)[0]?.values).toEqual(['1930', '1940'])

    const second = makeRecordingEntryLinesMock()
    await tool().execute({ accounts: [1930, '1940'] }, 'company-1', 'user-1', second.supabase)
    expect(lineAccountFilters(second.inCalls)[0]?.values).toEqual(['1930', '1940'])
  })

  it('rejects non-account values instead of dropping the filter', async () => {
    const { supabase } = makeRecordingEntryLinesMock()
    await expect(
      tool().execute({ accounts: 'kontorsmaterial' }, 'company-1', 'user-1', supabase),
    ).rejects.toThrow(/accounts must be an account number/)
    await expect(
      tool().execute({ account_from: 4000 as unknown as string, account_to: { x: 1 } }, 'company-1', 'user-1', supabase),
    ).rejects.toThrow(/account_to must be an account number/)
  })

  it('still caps accounts at 50 after normalization', async () => {
    const { supabase } = makeRecordingEntryLinesMock()
    const accounts = Array.from({ length: 51 }, (_, i) => 1000 + i).join(',')
    await expect(
      tool().execute({ accounts }, 'company-1', 'user-1', supabase),
    ).rejects.toThrow(/capped at 50/)
  })
})

describe('gnubok_query_journal: status default and balance integrity', () => {
  const tool = () => tools.find((t) => t.name === 'gnubok_query_journal')!

  // A storno pair on 2614: the reversed original (credit) and its posted
  // storno (debit). Under the ledger inclusion rule they net to zero; a
  // posted-only view sees just the storno leg and fabricates a +940.27
  // "balance". This is the exact shape that made a customer's agent find
  // phantom VAT residuals and demand a revert of correct books.
  const stornoPair = () => [
    makeLineRow({
      id: 'l-orig', account_number: '2614', debit_amount: 0, credit_amount: 940.27,
      entry_status: 'reversed', entry_date: '2026-05-31',
    }),
    makeLineRow({
      id: 'l-storno', account_number: '2614', debit_amount: 940.27, credit_amount: 0,
      entry_status: 'posted', entry_date: '2026-05-31', voucher_number: 2,
    }),
  ]

  it("declares status_filter_warning in the output schema and 'all' as the documented default", () => {
    const t = tool()
    const out = t.outputSchema as { properties?: Record<string, unknown> }
    expect(out.properties?.status_filter_warning).toBeDefined()
    const statusProp = (t.inputSchema as {
      properties: Record<string, { description?: string }>
    }).properties.status
    expect(statusProp.description).toMatch(/Default 'all'/)
  })

  it('defaults to posted + reversed so a storno pair nets to zero (ledger rule)', async () => {
    const { supabase, entryQueries } = makeTwoStepTextMock(stornoPair())
    const result = (await tool().execute(
      { accounts: ['2614'] },
      'company-1', 'user-1', supabase,
    )) as {
      lines: unknown[]
      totals: { net: number }
      status_filter_warning?: string
      applied_filters: { status: string }
    }

    expect(result.applied_filters.status).toBe('all')
    expect(result.lines).toHaveLength(2)
    expect(result.totals.net).toBe(0)
    expect(result.status_filter_warning).toBeUndefined()
    // The entry pass filters on BOTH statuses; no separate opposite-status
    // count query runs on the default path.
    const statusFilters = entryQueries().flatMap((q) =>
      q.filters.filter((f) => f.column === 'status'),
    )
    expect(statusFilters).toEqual([
      { op: 'in', column: 'status', value: ['posted', 'reversed'] },
    ])
  })

  it("explicit status 'posted' returns one leg and warns that totals are not balances", async () => {
    const { supabase, entryQueries } = makeTwoStepTextMock(stornoPair())
    const result = (await tool().execute(
      { accounts: ['2614'], status: 'posted' },
      'company-1', 'user-1', supabase,
    )) as {
      lines: Array<{ line_id: string }>
      totals: { net: number }
      status_filter_warning?: string
    }

    expect(result.lines.map((l) => l.line_id)).toEqual(['l-storno'])
    expect(result.totals.net).toBe(940.27)
    expect(result.status_filter_warning).toMatch(/can differ from account balances/)
    expect(result.status_filter_warning).toMatch(/status 'all'/)
    // Singular/plural agreement: one excluded entry reads "1 entry ... is".
    expect(result.status_filter_warning).toMatch(/1 entry with status 'reversed' in the filtered range is excluded/)
    // The warning is grounded in a real opposite-status count query.
    const oppositeCount = entryQueries().some((q) =>
      q.filters.some((f) => f.op === 'eq' && f.column === 'status' && f.value === 'reversed'),
    )
    expect(oppositeCount).toBe(true)
  })

  it('omits the warning when the one-leg filter excluded nothing', async () => {
    const rows = [
      makeLineRow({ id: 'l1', account_number: '2614', debit_amount: 100, entry_status: 'posted' }),
    ]
    const { supabase } = makeTwoStepTextMock(rows)
    const result = (await tool().execute(
      { accounts: ['2614'], status: 'posted' },
      'company-1', 'user-1', supabase,
    )) as { status_filter_warning?: string }
    expect(result.status_filter_warning).toBeUndefined()
  })

  it('rejects an unknown status value instead of matching nothing', async () => {
    const { supabase } = makeTwoStepTextMock([])
    await expect(
      tool().execute({ status: 'cancelled' }, 'company-1', 'user-1', supabase),
    ).rejects.toThrow(/status must be/)
  })

  // A draft is found by its id here to be posted (gnubok_post_draft_entry).
  it("status 'draft' lists the drafts by id and says they are in no balance", async () => {
    const { supabase, entryQueries } = makeTwoStepTextMock([
      makeLineRow({ id: 'l1', account_number: '6570', debit_amount: 61.25, entry_status: 'draft', voucher_number: 0 }),
    ])
    const result = (await tool().execute({ status: 'draft' }, 'company-1', 'user-1', supabase)) as {
      lines: Array<{ journal_entry_id: string; status: string }>
      status_filter_warning?: string
    }

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]).toMatchObject({ status: 'draft', journal_entry_id: expect.any(String) })
    expect(result.status_filter_warning).toMatch(/Drafts are not booked/)
    // Only the drafts are asked for: no count of posted or reversed entries.
    expect(
      entryQueries().flatMap((q) => q.filters.filter((f) => f.column === 'status')),
    ).toEqual([{ op: 'eq', column: 'status', value: 'draft' }])
  })
})

// Hosts do not enforce inputSchema types, and the entry filter used to apply
// the voucher range only to a number: "12" or "A12" skipped the filter while
// applied_filters still echoed it, so the whole journal came back labelled
// as voucher 12.
describe('gnubok_query_journal: voucher number arguments', () => {
  const tool = () => tools.find((t) => t.name === 'gnubok_query_journal')!
  const voucherFilters = (queries: FakeQuery[]) =>
    queries
      .filter((q) => q.table === 'journal_entries')
      .flatMap((q) => q.filters.filter((f) => f.column === 'voucher_number'))

  const rows = [
    makeLineRow({ id: 'l1', voucher_number: 11 }),
    makeLineRow({ id: 'l2', voucher_number: 12 }),
    makeLineRow({ id: 'l3', voucher_number: 13 }),
  ]

  it('reads a digit string as its number, filters on it and echoes the number', async () => {
    const { supabase, queries } = makeTwoStepTextMock(rows)
    const result = (await tool().execute(
      { voucher_number_from: '12', voucher_number_to: ' 12 ' },
      'company-1', 'user-1', supabase,
    )) as {
      lines: Array<{ line_id: string }>
      applied_filters: { voucher_number_from: unknown; voucher_number_to: unknown }
    }

    expect(voucherFilters(queries)).toContainEqual({ op: 'gte', column: 'voucher_number', value: 12 })
    expect(voucherFilters(queries)).toContainEqual({ op: 'lte', column: 'voucher_number', value: 12 })
    expect(result.lines.map((l) => l.line_id)).toEqual(['l2'])
    expect(result.applied_filters.voucher_number_from).toBe(12)
    expect(result.applied_filters.voucher_number_to).toBe(12)
  })

  it('keeps a numeric bound working as before', async () => {
    const { supabase, queries } = makeTwoStepTextMock(rows)
    await tool().execute({ voucher_number_from: 13 }, 'company-1', 'user-1', supabase)
    expect(voucherFilters(queries)).toContainEqual({ op: 'gte', column: 'voucher_number', value: 13 })
  })

  it('treats null as no bound', async () => {
    const { supabase, queries } = makeTwoStepTextMock(rows)
    const result = (await tool().execute(
      { voucher_number_from: null },
      'company-1', 'user-1', supabase,
    )) as { applied_filters: { voucher_number_from: unknown } }
    expect(voucherFilters(queries)).toEqual([])
    expect(result.applied_filters.voucher_number_from).toBeNull()
  })

  it('refuses any other non-number as a permanent VALIDATION_ERROR before querying', async () => {
    for (const value of ['A12', 'twelve', '', true, { n: 12 }, [12]]) {
      const { supabase, queries } = makeTwoStepTextMock(rows)
      const err = await tool()
        .execute({ voucher_number_to: value }, 'company-1', 'user-1', supabase)
        .then(() => null, (e: unknown) => e)
      expect(err, JSON.stringify(value)).toBeInstanceOf(Error)
      expect((err as Error).message).toMatch(/voucher_number_to must be a voucher number like 12/)
      const structured = getStructuredError(err)
      expect(structured.code).toBe('VALIDATION_ERROR')
      expect(structured.retryable).toBe(false)
      expect(queries).toEqual([])
    }
  })
})

// date_from/date_to reached SQL as given: a day past the month end, a range in
// one field or "0" failed the date cast and answered UNKNOWN_ERROR "Database
// error while running journal query", which tells an agent to retry.
describe('gnubok_query_journal: date arguments', () => {
  const tool = () => tools.find((t) => t.name === 'gnubok_query_journal')!
  const dateFilters = (queries: FakeQuery[]) =>
    queries
      .filter((q) => q.table === 'journal_entries')
      .flatMap((q) => q.filters.filter((f) => f.column === 'entry_date'))
  const rows = [makeLineRow({ id: 'l1' })]

  it.each([
    ['date_to', '2026-09-31', /date_to 2026-09-31 does not exist: that month ends on 2026-09-30/],
    ['date_to', '2026-02-29', /that month ends on 2026-02-28/],
    ['date_from', '2022-10-01 2023-09-30', /date_from must be one date, YYYY-MM-DD .*date_from plus date_to/],
    ['date_to', '0', /date_to must be one date, YYYY-MM-DD/],
    ['date_from', '2026-13-01', /the month must be 01-12/],
    ['date_from', ['2026-01-01'], /date_from must be one date/],
    ['date_to', '2026-09-30/2026-12-31', /date_to must be one date/],
  ])('refuses %s %j as a VALIDATION_ERROR naming the field, before querying', async (field, value, message) => {
    const { supabase, queries } = makeTwoStepTextMock(rows)
    const err = await tool()
      .execute({ [field]: value }, 'company-1', 'user-1', supabase)
      .then(() => null, (e: unknown) => e)

    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toMatch(message)
    expect(err).toMatchObject({ code: 'VALIDATION_ERROR', issues: [{ field }] })
    const structured = getStructuredError(err)
    expect(structured.code).toBe('VALIDATION_ERROR')
    expect(structured.retryable).toBe(false)
    expect(queries).toEqual([])
  })

  it('filters on a real date, a leap day included, and echoes it', async () => {
    const { supabase, queries } = makeTwoStepTextMock(rows)
    const result = (await tool().execute(
      { date_from: '2024-02-29', date_to: ' 2024-12-31 ' },
      'company-1', 'user-1', supabase,
    )) as { applied_filters: { date_from: unknown; date_to: unknown } }

    expect(dateFilters(queries)).toContainEqual({ op: 'gte', column: 'entry_date', value: '2024-02-29' })
    expect(dateFilters(queries)).toContainEqual({ op: 'lte', column: 'entry_date', value: '2024-12-31' })
    expect(result.applied_filters).toMatchObject({ date_from: '2024-02-29', date_to: '2024-12-31' })
  })

  it('keeps the forms the date cast took, passed on as YYYY-MM-DD', async () => {
    for (const [value, iso] of [
      ['2026-1-5', '2026-01-05'],
      ['2026-03-31T00:00:00Z', '2026-03-31'],
      ['2026-03-31 12:00', '2026-03-31'],
      [20260101, '2026-01-01'],
      ['20260101', '2026-01-01'],
    ] as const) {
      const { supabase, queries } = makeTwoStepTextMock(rows)
      await tool().execute({ date_from: value }, 'company-1', 'user-1', supabase)
      expect(dateFilters(queries), String(value)).toContainEqual({ op: 'gte', column: 'entry_date', value: iso })
    }
  })

  it('treats an empty or null date as no bound', async () => {
    const { supabase, queries } = makeTwoStepTextMock(rows)
    await tool().execute({ date_from: '', date_to: null }, 'company-1', 'user-1', supabase)
    expect(dateFilters(queries)).toEqual([])
  })
})

// Agent feedback seq 897234: a date range spanning two fiscal years summed the
// prior year's lines AND the IB verifikat that restates them, with nothing in
// the result saying so.
describe('gnubok_query_journal: totals_note when the sum crosses an IB verifikat', () => {
  const tool = () => tools.find((t) => t.name === 'gnubok_query_journal')!
  const PERIODS = [{ period_start: '2025-01-01' }, { period_start: '2026-01-01' }]

  function row(opts: {
    id: string
    entryId: string
    account: string
    debit: number
    credit: number
    date: string
    sourceType: string
    voucherNumber: number
    series?: string
    status?: string
  }) {
    return {
      id: opts.id, account_number: opts.account,
      debit_amount: opts.debit, credit_amount: opts.credit,
      currency: 'SEK', line_description: null, project: null, cost_center: null, sort_order: 0,
      journal_entries: {
        id: opts.entryId, voucher_number: opts.voucherNumber, voucher_series: opts.series ?? 'A',
        entry_date: opts.date, description: 'x', notes: null,
        source_type: opts.sourceType, status: opts.status ?? 'posted',
      },
    }
  }

  it('explains the double count when prior-year lines and the IB that restates them are both summed', async () => {
    const rows = [
      // Prior year: 1000 into the bank account.
      row({ id: 'l1', entryId: 'e-2025', account: '1930', debit: 1000, credit: 0, date: '2025-06-01', sourceType: 'manual', voucherNumber: 12 }),
      // New year's IB restates the same 1000.
      row({ id: 'l2', entryId: 'e-ib', account: '1930', debit: 1000, credit: 0, date: '2026-01-01', sourceType: 'opening_balance', voucherNumber: 1 }),
      row({ id: 'l3', entryId: 'e-ib', account: '2081', debit: 0, credit: 1000, date: '2026-01-01', sourceType: 'opening_balance', voucherNumber: 1 }),
    ]
    const { supabase, tables } = makeEntryLinesMock(rows, { periods: PERIODS })

    const result = (await tool().execute(
      { accounts: ['1930'], date_from: '2025-01-01', date_to: '2026-12-31' },
      'company-1', 'user-1', supabase,
    )) as { totals: { debit: number }; totals_note?: string }

    // The sum itself is unchanged: the note explains it, it does not "fix" it.
    expect(result.totals.debit).toBe(2000)
    expect(result.totals_note).toMatch(/opening-balance \(IB\) verifikat \(A1\)/)
    expect(result.totals_note).toMatch(/account 1930\b/)
    expect(result.totals_note).toMatch(/gnubok_get_balance_sheet/)
    expect(result.totals_note).toMatch(/2026-01-01/)
    expect(tables).toContain('fiscal_periods')
  })

  it('stays silent when the range starts at the IB (nothing before it is summed)', async () => {
    const rows = [
      row({ id: 'l2', entryId: 'e-ib', account: '1930', debit: 1000, credit: 0, date: '2026-01-01', sourceType: 'opening_balance', voucherNumber: 1 }),
      row({ id: 'l4', entryId: 'e-2026', account: '1930', debit: 0, credit: 300, date: '2026-02-01', sourceType: 'manual', voucherNumber: 2 }),
    ]
    const { supabase } = makeEntryLinesMock(rows, { periods: PERIODS })

    const result = (await tool().execute(
      { accounts: ['1930'], date_from: '2026-01-01' },
      'company-1', 'user-1', supabase,
    )) as { totals: { net: number }; totals_note?: string }

    expect(result.totals.net).toBe(700)
    expect(result.totals_note).toBeUndefined()
  })

  it('stays silent when the earlier lines are on another account than the IB lines', async () => {
    const rows = [
      row({ id: 'l1', entryId: 'e-2025', account: '3001', debit: 0, credit: 500, date: '2025-06-01', sourceType: 'manual', voucherNumber: 12 }),
      row({ id: 'l2', entryId: 'e-ib', account: '1930', debit: 1000, credit: 0, date: '2026-01-01', sourceType: 'opening_balance', voucherNumber: 1 }),
    ]
    const { supabase } = makeEntryLinesMock(rows, { periods: PERIODS })

    const result = (await tool().execute(
      { date_from: '2025-01-01' },
      'company-1', 'user-1', supabase,
    )) as { totals_note?: string }

    expect(result.totals_note).toBeUndefined()
  })

  // crm#1731: an ordinary mid-year verifikat tagged opening_balance (the old
  // "Märk som IB" door) was read as the fiscal year's IB, so the note told
  // the agent the year started on its date and that everything before it on
  // the account was counted twice.
  it('does not read a tagged verifikat off a fiscal year start as the IB, and says it is ordinary movement', async () => {
    const rows = [
      row({ id: 'l1', entryId: 'e-ib', account: '1930', debit: 5000, credit: 0, date: '2026-01-01', sourceType: 'opening_balance', voucherNumber: 1 }),
      row({ id: 'l2', entryId: 'e-feb', account: '1930', debit: 0, credit: 200, date: '2026-02-15', sourceType: 'bank_transaction', voucherNumber: 7 }),
      row({ id: 'l3', entryId: 'e-c9', account: '1930', debit: 0, credit: 300, date: '2026-05-20', sourceType: 'opening_balance', voucherNumber: 9, series: 'C' }),
      row({ id: 'l4', entryId: 'e-jul', account: '1930', debit: 1000, credit: 0, date: '2026-07-01', sourceType: 'bank_transaction', voucherNumber: 20 }),
    ]
    const { supabase } = makeEntryLinesMock(rows, { periods: PERIODS })

    const result = (await tool().execute(
      { accounts: ['1930'], date_from: '2026-01-01', date_to: '2026-12-31' },
      'company-1', 'user-1', supabase,
    )) as { totals: { net: number }; totals_note?: string }

    expect(result.totals.net).toBe(5500)
    expect(result.totals_note).toBeDefined()
    expect(result.totals_note).not.toMatch(/counted twice/)
    expect(result.totals_note).not.toMatch(/fiscal year start \(2026-05-20\)/)
    expect(result.totals_note).toMatch(/The totals include C9 \(2026-05-20\), tagged opening_balance but not dated on the first day of a fiscal year/)
    expect(result.totals_note).toMatch(/It is not an opening balance \(IB\)/)
    expect(result.totals_note).toMatch(/ordinary movement/)
    expect(result.totals_note).toMatch(/gnubok_list_fiscal_periods/)
  })

  it('measures a real crossing from the year-start IB, not from a later tagged verifikat', async () => {
    const rows = [
      row({ id: 'l1', entryId: 'e-2025', account: '1930', debit: 1000, credit: 0, date: '2025-06-01', sourceType: 'manual', voucherNumber: 12 }),
      row({ id: 'l2', entryId: 'e-ib', account: '1930', debit: 1000, credit: 0, date: '2026-01-01', sourceType: 'opening_balance', voucherNumber: 1 }),
      row({ id: 'l3', entryId: 'e-c9', account: '1930', debit: 0, credit: 300, date: '2026-05-20', sourceType: 'opening_balance', voucherNumber: 9, series: 'C' }),
    ]
    const { supabase } = makeEntryLinesMock(rows, { periods: PERIODS })

    const result = (await tool().execute(
      { accounts: ['1930'], date_from: '2025-01-01', date_to: '2026-12-31' },
      'company-1', 'user-1', supabase,
    )) as { totals_note?: string }

    expect(result.totals_note).toMatch(/opening-balance \(IB\) verifikat \(A1\) on account 1930/)
    expect(result.totals_note).toMatch(/fiscal year start \(2026-01-01\)/)
    expect(result.totals_note).not.toMatch(/fiscal year start \(2026-05-20\)/)
    expect(result.totals_note).toMatch(/The totals include C9 \(2026-05-20\)/)
  })

  it('reads a tagged verifikat on a mid-year first fiscal year start as that year\'s IB', async () => {
    const rows = [
      row({ id: 'l1', entryId: 'e-pre', account: '1930', debit: 800, credit: 0, date: '2026-05-01', sourceType: 'import', voucherNumber: 3 }),
      row({ id: 'l2', entryId: 'e-ib', account: '1930', debit: 800, credit: 0, date: '2026-05-20', sourceType: 'opening_balance', voucherNumber: 1 }),
    ]
    const { supabase } = makeEntryLinesMock(rows, { periods: [{ period_start: '2026-05-20' }] })

    const result = (await tool().execute(
      { accounts: ['1930'] },
      'company-1', 'user-1', supabase,
    )) as { totals_note?: string }

    expect(result.totals_note).toMatch(/fiscal year start \(2026-05-20\)/)
    expect(result.totals_note).not.toMatch(/The totals include/)
  })

  it('names at most ten off-start verifikat, oldest first, and counts the rest', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => {
      const day = String(i + 2).padStart(2, '0')
      return row({ id: `l${i}`, entryId: `e${i}`, account: '1930', debit: 10, credit: 0, date: `2026-03-${day}`, sourceType: 'opening_balance', voucherNumber: i + 1, series: 'C' })
    }).reverse()
    const { supabase } = makeEntryLinesMock(rows, { periods: PERIODS })

    const result = (await tool().execute(
      { accounts: ['1930'] },
      'company-1', 'user-1', supabase,
    )) as { totals_note?: string }

    expect(result.totals_note).toMatch(/The totals include C1 \(2026-03-02\), C2 \(2026-03-03\),/)
    expect(result.totals_note).toMatch(/C10 \(2026-03-11\) and 2 more, tagged opening_balance/)
    expect(result.totals_note).not.toMatch(/C11/)
    expect(result.totals_note).toMatch(/They are not an opening balance \(IB\)/)
  })

  it('drops the note, not the query, when the fiscal periods cannot be read', async () => {
    const rows = [
      row({ id: 'l1', entryId: 'e-2025', account: '1930', debit: 1000, credit: 0, date: '2025-06-01', sourceType: 'manual', voucherNumber: 12 }),
      row({ id: 'l2', entryId: 'e-ib', account: '1930', debit: 1000, credit: 0, date: '2026-01-01', sourceType: 'opening_balance', voucherNumber: 1 }),
    ]
    const { supabase } = makeEntryLinesMock(rows, { periodError: true })

    const result = (await tool().execute(
      { accounts: ['1930'] },
      'company-1', 'user-1', supabase,
    )) as { totals: { debit: number }; totals_note?: string }

    expect(result.totals.debit).toBe(2000)
    expect(result.totals_note).toBeUndefined()
  })
})

describe('gnubok_query_journal: reverse-charge basis pair', () => {
  const tool = () => tools.find((t) => t.name === 'gnubok_query_journal')!

  /** One line of a verifikat; lines sharing entryId share one parent entry. */
  function row(id: string, entryId: string, account: string, debit: number, credit: number) {
    return {
      id, account_number: account, debit_amount: debit, credit_amount: credit,
      currency: 'SEK', line_description: null, project: null, cost_center: null, sort_order: 0,
      journal_entries: {
        id: entryId, voucher_number: 7, voucher_series: 'A', entry_date: '2026-03-10',
        description: 'Software subscription', notes: null, source_type: 'bank_transaction', status: 'posted',
      },
    }
  }

  type Result = {
    lines: Array<{ account_number: string; debit: number; credit: number; reverse_charge_basis?: boolean }>
    groups: Array<{ key: string; debit: number; credit: number; net: number; line_count: number; reverse_charge_basis?: boolean }>
    totals: { debit: number; credit: number; net: number }
    reverse_charge_basis_note?: string
  }

  it('marks the 45xx and 4598 groups and lines and explains the pair, leaving every amount as booked', async () => {
    // An EU service bought for 1000: the cost on 5420 and the basis pair beside it.
    const rows = [
      row('l1', 'e1', '5420', 1000, 0),
      row('l2', 'e1', '4535', 1000, 0),
      row('l3', 'e1', '4598', 0, 1000),
    ]
    const { supabase } = makeEntryLinesMock(rows)

    const result = (await tool().execute(
      { account_from: '4000', account_to: '7999', group_by: 'account_number' },
      'company-1', 'user-1', supabase,
    )) as Result

    expect(result.groups).toEqual([
      { key: '5420', debit: 1000, credit: 0, net: 1000, line_count: 1 },
      { key: '4535', debit: 1000, credit: 0, net: 1000, line_count: 1, reverse_charge_basis: true },
      { key: '4598', debit: 0, credit: 1000, net: -1000, line_count: 1, reverse_charge_basis: true },
    ])
    expect(result.totals).toEqual({ debit: 2000, credit: 1000, net: 1000 })
    const flagged = Object.fromEntries(result.lines.map((l) => [l.account_number, l.reverse_charge_basis]))
    expect(flagged).toEqual({ '5420': undefined, '4535': true, '4598': true })
    expect(result.reverse_charge_basis_note).toMatch(/ruta 20-24/)
    expect(result.reverse_charge_basis_note).toMatch(/net to zero/)
  })

  it('carries neither the mark nor the note when no basis account is in the match set', async () => {
    const rows = [
      row('l1', 'e1', '5420', 1000, 0),
      row('l2', 'e2', '6540', 400, 0),
    ]
    const { supabase } = makeEntryLinesMock(rows)

    const result = (await tool().execute(
      { account_from: '4000', account_to: '7999', group_by: 'account_number' },
      'company-1', 'user-1', supabase,
    )) as Result

    expect(result.groups.every((g) => !('reverse_charge_basis' in g))).toBe(true)
    expect(result.lines.every((l) => !('reverse_charge_basis' in l))).toBe(true)
    expect(result).not.toHaveProperty('reverse_charge_basis_note')
  })
})
