import { describe, it, expect, vi, beforeEach } from 'vitest'

// The period's unlinked IB verifikat has its own tests
// (opening-balance/unlinked.test.ts, opening-balances.test.ts); here the
// year has none, so the queued journal reads stay the report's own.
vi.mock('@/lib/import/opening-balance/unlinked', () => ({
  findUnlinkedOpeningBalance: vi.fn(async () => null),
}))

// ============================================================
// Mock: sequential result queue
// ============================================================

let resultIdx: number
let results: Array<{ data?: unknown; error?: unknown }>
// `.eq()` args recorded per table so tests can assert on query shape (e.g.
// that the dimension registry fetch does NOT filter is_active: the latent
// undeclared-#OBJEKT bug was exactly such a filter).
let eqCallsByTable: Record<string, Array<[string, unknown]>>

function makeBuilder(table: string) {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'in', 'order', 'range', 'lt', 'lte', 'gte', 'gt', 'limit', 'neq']) {
    b[m] = vi.fn().mockReturnValue(b)
  }
  b.eq = vi.fn().mockImplementation((column: string, value: unknown) => {
    ;(eqCallsByTable[table] ??= []).push([column, value])
    return b
  })
  b.single = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  b.maybeSingle = b.single
  b.then = (resolve: (v: unknown) => void) => resolve(results[resultIdx++] ?? { data: null, error: null })
  return b
}

function makeClient() {
  return {
    from: vi.fn().mockImplementation((table: string) => makeBuilder(table)),
    // `rpc` drains the same queue so tests can intersperse RPC + table fetches.
    // SIE export calls `compute_prior_opening_balances` via getOpeningBalances
    // whenever `opening_balance_entry_id` is null (the multi-year-import path).
    rpc: vi.fn().mockImplementation(async (name:string) => {
      if (name === 'acquire_sie_period_read') return {data:'read-lease',error:null}
      if (name === 'finish_sie_period_read') return {data:null,error:null}
      return results[resultIdx++] ?? { data: null, error: null }
    }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}

import { encodeSIEToCP437, generateSIEExport } from '../sie-export'
import type { SIEExportOptions, SIESelection } from '@/types'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'

let supabase: ReturnType<typeof makeClient>

beforeEach(() => {
  vi.clearAllMocks()
  resultIdx = 0
  results = []
  eqCallsByTable = {}
  supabase = makeClient()
})

const baseOptions = {
  fiscal_period_id: 'period-1',
  company_name: 'Test AB',
  org_number: '556677-8899',
  program_name: 'ERPBase',
}

// Queue consumption order (dimensions registry replaced cost_centers/projects):
//   0: fiscal_periods.single()
//   1: previous fiscal period .maybeSingle() (#RAR -1, the period ending the
//      day before this one starts)
//   2: chart_of_accounts        (fetchAllRows)
//   3: journal_entries          (fetchAllRows)
//   4: journal_entry_lines      (fetchLinesByEntryIds; SKIPPED when slot 3
//      returned no entries, so empty-period tests queue nothing here)
//   5: dimensions               (registry #DIM/#UNDERDIM rows)
//   6: dimension_values         (registry #OBJEKT rows)
//   7: opening balances (RPC fallback, or the OB entry ownership check +
//      its lines when opening_balance_entry_id is set: two slots)

// Registry fixtures for the system dims (seeded by ensure_company_dimensions).
const dimKostnadsstalle = { id: 'dim-1', sie_dim_no: 1, parent_sie_dim_no: null, name: 'Kostnadsställe' }
const dimProjekt = { id: 'dim-6', sie_dim_no: 6, parent_sie_dim_no: null, name: 'Projekt' }

describe('generateSIEExport', () => {
  it('throws when fiscal period not found', async () => {
    results = [
      // 0: fiscal_periods.single() → null
      { data: null, error: null },
    ]

    await expect(generateSIEExport(supabase, 'company-1', baseOptions))
      .rejects.toThrow('Fiscal period not found')
  })

  it('generates correct header format', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries (no entries -> line fetch skipped)
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // opening balances RPC
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)
    const lines = output.split('\r\n')

    expect(lines[0]).toBe('#FLAGGA 0')
    expect(lines[1]).toBe('#FORMAT PC8')
    expect(lines[2]).toBe('#SIETYP 4')
    expect(lines[3]).toMatch(/^#PROGRAM "ERPBase" "1\.0"$/)
    expect(lines[4]).toMatch(/^#GEN \d{8}$/)
    expect(lines[5]).toBe('#ORGNR 556677-8899')
    expect(lines[6]).toBe('#FNAMN "Test AB"')
    expect(lines[7]).toBe('#RAR 0 20240101 20241231')
  })

  it("stamps #GEN with the Swedish day, also on New Year's night", async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // opening balances RPC
    ]
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-31T23:30:00Z'))
    try {
      const output = await generateSIEExport(supabase, 'company-1', baseOptions)
      expect(output.split('\r\n')[4]).toBe('#GEN 20270101')
    } finally {
      vi.useRealTimers()
    }
  })

  it('hyphenates a bare 10-digit org_number in #ORGNR', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries (no entries -> line fetch skipped)
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // opening balances RPC
    ]

    const output = await generateSIEExport(supabase, 'company-1', {
      ...baseOptions,
      org_number: '5566778899',
    })

    expect(output).toContain('#ORGNR 556677-8899')
  })

  it('omits #ORGNR when org_number is null', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries (no entries -> line fetch skipped)
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', {
      ...baseOptions,
      org_number: null,
    })

    expect(output).not.toContain('#ORGNR')
  })

  it('generates #KONTO and #SRU for accounts', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      {
        data: [
          { account_number: '1930', account_name: 'Företagskonto', sru_code: '7301', is_active: true },
          { account_number: '3001', account_name: 'Försäljning', sru_code: null, is_active: true },
        ],
        error: null,
      },
      { data: [], error: null }, // journal_entries (no entries -> line fetch skipped)
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#KONTO 1930 "Företagskonto"')
    expect(output).toContain('#SRU 1930 7301')
    expect(output).toContain('#KONTO 3001 "Försäljning"')
    // No SRU for 3001 since sru_code is null
    expect(output).not.toContain('#SRU 3001')
  })

  it('generates #VER and #TRANS for journal entries', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      {
        // journal_entries (no embedded lines: those come from the next slot)
        data: [
          { id: 'e1', entry_date: '2024-03-15', voucher_number: 1, voucher_series: 'A', description: 'Sale invoice', status: 'posted' },
        ],
        error: null,
      },
      {
        // journal_entry_lines: each carries journal_entry_id for grouping
        data: [
          { journal_entry_id: 'e1', account_number: '1510', debit_amount: 1250, credit_amount: 0, line_description: null, dimensions: {} },
          { journal_entry_id: 'e1', account_number: '3001', debit_amount: 0, credit_amount: 1000, line_description: 'Revenue', dimensions: {} },
          { journal_entry_id: 'e1', account_number: '2611', debit_amount: 0, credit_amount: 250, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#VER "A" 1 20240315 "Sale invoice"')
    expect(output).toContain('{')
    expect(output).toContain('\t#TRANS 1510 {} 1250.00 20240315')
    expect(output).toContain('\t#TRANS 3001 {} -1000.00 20240315 "Revenue"')
    expect(output).toContain('\t#TRANS 2611 {} -250.00 20240315')
    expect(output).toContain('}')
  })

  it('generates #DIM and #OBJEKT for registry dimensions', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries (no entries -> line fetch skipped)
      { data: [dimKostnadsstalle, dimProjekt], error: null }, // dimensions
      {
        data: [
          { dimension_id: 'dim-1', code: 'CC1', name: 'Avdelning 1' },
          { dimension_id: 'dim-6', code: 'P001', name: 'Projekt Alpha' },
        ],
        error: null,
      },
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#DIM 1 "Kostnadsställe"')
    expect(output).toContain('#DIM 6 "Projekt"')
    expect(output).toContain('#OBJEKT 1 "CC1" "Avdelning 1"')
    expect(output).toContain('#OBJEKT 6 "P001" "Projekt Alpha"')
  })

  it('includes dimension objects in #TRANS lines from the jsonb map', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      {
        data: [
          { id: 'e1', entry_date: '2024-03-15', voucher_number: 1, voucher_series: 'A', description: 'With dimensions', status: 'posted' },
        ],
        error: null,
      },
      {
        data: [
          { journal_entry_id: 'e1', account_number: '5010', debit_amount: 8000, credit_amount: 0, line_description: null, dimensions: { '1': 'CC1', '6': 'P001' } },
          { journal_entry_id: 'e1', account_number: '1930', debit_amount: 0, credit_amount: 8000, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      { data: [dimKostnadsstalle, dimProjekt], error: null }, // dimensions
      {
        data: [
          { dimension_id: 'dim-1', code: 'CC1', name: 'Avdelning 1' },
          { dimension_id: 'dim-6', code: 'P001', name: 'Projekt Alpha' },
        ],
        error: null,
      },
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('\t#TRANS 5010 {1 "CC1" 6 "P001"} 8000.00 20240315')
    expect(output).toContain('\t#TRANS 1930 {} -8000.00 20240315')
  })

  it('declares INACTIVE registry values as #OBJEKT (undeclared-object regression)', async () => {
    // Latent bug in the legacy read path: the registry fetch filtered
    // is_active=true, so a line referencing an archived code serialized into
    // #TRANS while its #OBJEKT declaration was missing: Visma rejects such
    // files. The registry fetch must NOT filter on is_active.
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      {
        data: [
          { id: 'e1', entry_date: '2024-05-02', voucher_number: 1, voucher_series: 'A', description: 'Archived code', status: 'posted' },
        ],
        error: null,
      },
      {
        data: [
          { journal_entry_id: 'e1', account_number: '5010', debit_amount: 500, credit_amount: 0, line_description: null, dimensions: { '1': 'CC9' } },
          { journal_entry_id: 'e1', account_number: '1930', debit_amount: 0, credit_amount: 500, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      { data: [dimKostnadsstalle], error: null }, // dimensions
      // The archived (is_active=false) value row IS returned by the query
      // because the export must not filter it out.
      { data: [{ dimension_id: 'dim-1', code: 'CC9', name: 'Nedlagd avdelning', is_active: false }], error: null },
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    // Declared with its registry name (not synthesized code-as-name)
    expect(output).toContain('#DIM 1 "Kostnadsställe"')
    expect(output).toContain('#OBJEKT 1 "CC9" "Nedlagd avdelning"')
    expect(output).toContain('\t#TRANS 5010 {1 "CC9"} 500.00 20240502')
    // Query-shape guard: neither registry fetch may filter on is_active:
    // that is the exact filter that caused the undeclared-#OBJEKT bug.
    expect(eqCallsByTable['dimensions'] ?? []).not.toContainEqual(['is_active', true])
    expect(eqCallsByTable['dimension_values'] ?? []).not.toContainEqual(['is_active', true])
  })

  it('declares registry values past the 1000-row page with their registry names', async () => {
    // PostgREST caps a read at 1000 rows. The registry read used to be one
    // unpaginated query, so every code past the cap was declared with a
    // synthesized name = code: a placeholder in a file kept seven years.
    const firstPage = Array.from({ length: 1000 }, (_, i) => ({
      dimension_id: 'dim-6',
      code: `P${String(i).padStart(4, '0')}`,
      name: `Projekt ${i}`,
    }))
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      {
        data: [
          { id: 'e1', entry_date: '2024-05-02', voucher_number: 1, voucher_series: 'A', description: 'Late code', status: 'posted' },
        ],
        error: null,
      },
      {
        data: [
          { journal_entry_id: 'e1', account_number: '5010', debit_amount: 500, credit_amount: 0, line_description: null, dimensions: { '6': 'P1500' } },
          { journal_entry_id: 'e1', account_number: '1930', debit_amount: 0, credit_amount: 500, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      { data: [dimProjekt], error: null }, // dimensions
      { data: firstPage, error: null }, // dimension_values, a full first page
      { data: [{ dimension_id: 'dim-6', code: 'P1500', name: 'Villa Almgren' }], error: null }, // page 2
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#OBJEKT 6 "P1500" "Villa Almgren"')
    expect(output).not.toContain('#OBJEKT 6 "P1500" "P1500"')
    expect(output).toContain('#OBJEKT 6 "P0999" "Projekt 999"')
    expect(output).toContain('\t#TRANS 5010 {6 "P1500"} 500.00 20240502')
  })

  it('synthesizes #DIM and #OBJEKT for orphan line codes with no registry rows', async () => {
    // Free-text writers can still mint dimension numbers/codes until the
    // write-path PR: every referenced (dimNo, code) pair must be declared,
    // never silently dropped. Dim 6 resolves from the SIE reserved-number
    // seed; dim 13 falls back to "Dimension n"; both codes get name = code.
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      {
        data: [
          { id: 'e1', entry_date: '2024-02-01', voucher_number: 1, voucher_series: 'A', description: 'Orphans', status: 'posted' },
        ],
        error: null,
      },
      {
        data: [
          { journal_entry_id: 'e1', account_number: '4010', debit_amount: 900, credit_amount: 0, line_description: null, dimensions: { '6': 'GHOST', '13': 'X1' } },
          { journal_entry_id: 'e1', account_number: '1930', debit_amount: 0, credit_amount: 900, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      { data: [], error: null }, // dimensions: registry is empty
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#DIM 6 "Projekt"')
    expect(output).toContain('#DIM 13 "Dimension 13"')
    expect(output).toContain('#OBJEKT 6 "GHOST" "GHOST"')
    expect(output).toContain('#OBJEKT 13 "X1" "X1"')
    expect(output).toContain('\t#TRANS 4010 {6 "GHOST" 13 "X1"} 900.00 20240201')
  })

  it('serializes multi-dimension lines sorted by numeric dimension number', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      {
        data: [
          { id: 'e1', entry_date: '2024-04-10', voucher_number: 1, voucher_series: 'A', description: 'Multi-dim', status: 'posted' },
        ],
        error: null,
      },
      {
        // Keys deliberately out of order: output must sort 1 < 6 < 7
        data: [
          { journal_entry_id: 'e1', account_number: '7010', debit_amount: 30000, credit_amount: 0, line_description: null, dimensions: { '7': 'EMP1', '1': 'KS01', '6': 'P001' } },
          { journal_entry_id: 'e1', account_number: '1930', debit_amount: 0, credit_amount: 30000, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      { data: [dimKostnadsstalle, dimProjekt], error: null }, // dimensions
      {
        data: [
          { dimension_id: 'dim-1', code: 'KS01', name: 'Kontoret' },
          { dimension_id: 'dim-6', code: 'P001', name: 'Projekt Alpha' },
        ],
        error: null,
      },
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('\t#TRANS 7010 {1 "KS01" 6 "P001" 7 "EMP1"} 30000.00 20240410')
    // Dim 7 has no registry row → synthesized from the SIE reserved seed,
    // with the orphan employee code declared.
    expect(output).toContain('#DIM 7 "Anställd"')
    expect(output).toContain('#OBJEKT 7 "EMP1" "EMP1"')
  })

  it('emits #UNDERDIM for child dimensions and declares the parent', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries (no entries -> line fetch skipped)
      {
        // Kostnadsbärare (2) is a sub-dimension of Kostnadsställe (1); the
        // parent has NO values of its own: it must still be declared because
        // an #UNDERDIM referencing an undeclared parent is invalid.
        data: [
          dimKostnadsstalle,
          { id: 'dim-2', sie_dim_no: 2, parent_sie_dim_no: 1, name: 'Kostnadsbärare' },
        ],
        error: null,
      },
      { data: [{ dimension_id: 'dim-2', code: 'KB1', name: 'Bärare 1' }], error: null },
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#DIM 1 "Kostnadsställe"')
    expect(output).toContain('#UNDERDIM 2 "Kostnadsbärare" 1')
    expect(output).toContain('#OBJEKT 2 "KB1" "Bärare 1"')
    // The parent was pulled in as a declaration only, no #UNDERDIM for it
    expect(output).not.toContain('#UNDERDIM 1')
  })

  it('declares a parent #DIM before an #UNDERDIM child with a LOWER number', async () => {
    // SIE4 requires the parent to be declared before any #UNDERDIM that
    // references it. A registry can hold a child whose sie_dim_no is LOWER
    // than its parent's (dim 3 under dim 7 here), so a single numeric sort
    // would emit the #UNDERDIM first: the two-pass emit (#DIM roots first,
    // then #UNDERDIM) must keep the parent ahead.
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      {
        data: [
          { id: 'e1', entry_date: '2024-03-01', voucher_number: 1, voucher_series: 'A', description: 'Child below parent', status: 'posted' },
        ],
        error: null,
      },
      {
        data: [
          { journal_entry_id: 'e1', account_number: '5010', debit_amount: 700, credit_amount: 0, line_description: null, dimensions: { '3': 'UND1', '7': 'EMP1' } },
          { journal_entry_id: 'e1', account_number: '1930', debit_amount: 0, credit_amount: 700, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      {
        // dim 3 is a child of dim 7, numerically BEFORE its parent.
        data: [
          { id: 'dim-3', sie_dim_no: 3, parent_sie_dim_no: 7, name: 'Underavdelning' },
          { id: 'dim-7', sie_dim_no: 7, parent_sie_dim_no: null, name: 'Anställd' },
        ],
        error: null,
      },
      {
        data: [
          { dimension_id: 'dim-3', code: 'UND1', name: 'Under 1' },
          { dimension_id: 'dim-7', code: 'EMP1', name: 'Anna' },
        ],
        error: null,
      },
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#DIM 7 "Anställd"')
    expect(output).toContain('#UNDERDIM 3 "Underavdelning" 7')
    // The parent #DIM must precede the child #UNDERDIM in the file.
    expect(output.indexOf('#DIM 7 "Anställd"')).toBeLessThan(
      output.indexOf('#UNDERDIM 3 "Underavdelning" 7'),
    )
  })

  it('generates #UB for class 1-2 and #RES for class 3-8', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      {
        data: [
          { id: 'e1', entry_date: '2024-01-15', voucher_number: 1, voucher_series: 'A', description: 'Sale', status: 'posted' },
        ],
        error: null,
      },
      {
        data: [
          { journal_entry_id: 'e1', account_number: '1510', debit_amount: 1250, credit_amount: 0, line_description: null, dimensions: {} },
          { journal_entry_id: 'e1', account_number: '3001', debit_amount: 0, credit_amount: 1000, line_description: null, dimensions: {} },
          { journal_entry_id: 'e1', account_number: '2611', debit_amount: 0, credit_amount: 250, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    // Account 1510 (class 1) → #UB, balance = 1250 - 0 = 1250
    expect(output).toContain('#UB 0 1510 1250.00')
    // Account 2611 (class 2) → #UB, balance = 0 - 250 = -250
    expect(output).toContain('#UB 0 2611 -250.00')
    // Account 3001 (class 3) → #RES, balance = 0 - 1000 = -1000
    expect(output).toContain('#RES 0 3001 -1000.00')
  })

  it('escapes quotes in descriptions', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      {
        data: [
          { id: 'e1', entry_date: '2024-01-15', voucher_number: 1, voucher_series: 'A', description: 'Invoice for "consulting"', status: 'posted' },
        ],
        error: null,
      },
      {
        data: [
          { journal_entry_id: 'e1', account_number: '1930', debit_amount: 100, credit_amount: 0, line_description: null, dimensions: {} },
          { journal_entry_id: 'e1', account_number: '3001', debit_amount: 0, credit_amount: 100, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#VER "A" 1 20240115 "Invoice for \\"consulting\\""')
  })

  it('keeps a description with line breaks on one record line', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      {
        data: [
          { id: 'e1', entry_date: '2024-01-15', voucher_number: 1, voucher_series: 'A', description: 'Periodisering: Konsultation\nSeptember 2026', status: 'posted' },
        ],
        error: null,
      },
      {
        data: [
          { journal_entry_id: 'e1', account_number: '1930', debit_amount: 100, credit_amount: 0, line_description: 'Rad 1\r\nRad 2', dimensions: {} },
          { journal_entry_id: 'e1', account_number: '3001', debit_amount: 0, credit_amount: 100, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#VER "A" 1 20240115 "Periodisering: Konsultation September 2026"')
    expect(output).toContain('"Rad 1 Rad 2"')
  })

  it('escapes backslashes so the escape character itself round-trips', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      {
        data: [
          { id: 'e1', entry_date: '2024-01-15', voucher_number: 1, voucher_series: 'A', description: 'Sökväg C:\\temp\\"fil"', status: 'posted' },
        ],
        error: null,
      },
      {
        data: [
          { journal_entry_id: 'e1', account_number: '1930', debit_amount: 100, credit_amount: 0, line_description: null, dimensions: {} },
          { journal_entry_id: 'e1', account_number: '3001', debit_amount: 0, credit_amount: 100, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#VER "A" 1 20240115 "Sökväg C:\\\\temp\\\\\\"fil\\""')
    // Every record is one line: no line starts with something other than a
    // (possibly indented) record tag or a brace.
    for (const line of output.split('\r\n')) {
      if (line.length === 0) continue
      expect(line).toMatch(/^\s*(#|\{|\})/)
    }
  })

  it('uses \\r\\n line endings', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries (no entries -> line fetch skipped)
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    // Every line should end with \r\n
    expect(output).toContain('\r\n')
    // Should not have bare \n (that isn't preceded by \r)
    const lines = output.split('\r\n')
    for (const line of lines.slice(0, -1)) {
      expect(line).not.toContain('\n')
    }
    // File should end with \r\n
    expect(output.endsWith('\r\n')).toBe(true)
  })

  it('produces no #VER lines when no entries exist', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries (no entries -> line fetch skipped)
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).not.toContain('#VER')
    expect(output).not.toContain('#TRANS')
  })

  it('produces no #DIM lines when no dimensions exist', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries (no entries -> line fetch skipped)
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).not.toContain('#DIM')
    expect(output).not.toContain('#OBJEKT')
  })

  it('keeps seeded-but-unused system dimensions silent (no #DIM without values or tagged lines)', async () => {
    // ensure_company_dimensions lazily seeds dims 1/6 for any company that
    // touches the dimensions UI: a company that merely visited the register
    // page must still get a dimension-free file.
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries (no entries -> line fetch skipped)
      { data: [dimKostnadsstalle, dimProjekt], error: null }, // dimensions: seeded, valueless
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).not.toContain('#DIM')
    expect(output).not.toContain('#OBJEKT')
  })

  it('does not truncate large periods: every voucher and its lines are exported', async () => {
    // Regression test for the user-reported bug: the previous nested
    // `select('*, lines:journal_entry_lines(*)')` query hit PostgREST's
    // embedded-resource row ceiling and silently truncated to ~30 vouchers.
    // The pagination fix fetches entries and lines as separate paginated
    // queries, so a period far larger than any single page round-trips fully.
    const ENTRY_COUNT = 2500 // well past the 1000-row PostgREST page size

    const entries = Array.from({ length: ENTRY_COUNT }, (_, i) => ({
      id: `e${i + 1}`,
      entry_date: '2024-06-01',
      voucher_number: i + 1,
      voucher_series: 'A',
      description: `Voucher ${i + 1}`,
      status: 'posted',
    }))

    const lines = entries.flatMap((e, i) => [
      { id: `l${i * 2 + 1}`, journal_entry_id: e.id, account_number: '1510', debit_amount: 100, credit_amount: 0, line_description: null, dimensions: {} },
      { id: `l${i * 2 + 2}`, journal_entry_id: e.id, account_number: '3001', debit_amount: 0, credit_amount: 100, line_description: null, dimensions: {} },
    ])

    // fetchAllRows paginates at PAGE_SIZE = 1000; chunk the mock data so the
    // queue mimics real multi-page round-trips and the loop stops on a short page.
    function paginate<T>(rows: T[]): Array<{ data: T[]; error: null }> {
      const PAGE = 1000
      const pages: Array<{ data: T[]; error: null }> = []
      for (let i = 0; i < rows.length; i += PAGE) {
        pages.push({ data: rows.slice(i, i + PAGE), error: null })
      }
      // Ensure a final short page so fetchAllRows terminates when the data is
      // an exact multiple of PAGE_SIZE.
      if (rows.length % PAGE === 0) pages.push({ data: [], error: null })
      // Past two full pages fetchAllRows reads three pages at once, so the
      // last window asks for up to two pages past the end; this queue
      // answers in call order, not by range, so those get empty pages too.
      if (rows.length > 2 * PAGE) pages.push({ data: [], error: null }, { data: [], error: null })
      return pages
    }

    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      ...paginate(entries), // journal_entries: 3 pages (1000 + 1000 + 500)
      ...paginate(lines), // journal_entry_lines: 5000 rows → 5 pages
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [], error: null }, // RPC fallback
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    // Every voucher present: including the first, last, and a middle one
    // that the old ~30-row cap would have dropped.
    const verCount = (output.match(/#VER /g) || []).length
    expect(verCount).toBe(ENTRY_COUNT)
    expect(output).toContain('#VER "A" 1 20240601 "Voucher 1"')
    expect(output).toContain(`#VER "A" 1500 20240601 "Voucher 1500"`)
    expect(output).toContain(`#VER "A" ${ENTRY_COUNT} 20240601 "Voucher ${ENTRY_COUNT}"`)

    // Lines were stitched onto their entries (two #TRANS per voucher)
    const transCount = (output.match(/#TRANS /g) || []).length
    expect(transCount).toBe(ENTRY_COUNT * 2)
  })

  it('emits #IB from compute_prior_opening_balances RPC fallback when opening_balance_entry_id is null', async () => {
    // Reproduces the user-reported bug: after a multi-year SIE import the
    // continuation-import guard intentionally leaves opening_balance_entry_id
    // NULL, and previously the SIE export silently produced zero #IB records,
    // collapsing #UB to current-period movements only. The fix wires SIE
    // export to getOpeningBalances() so the RPC backs up the missing link.
    results = [
      // period: note: no opening_balance_entry_id, so getOpeningBalances
      // falls through to the RPC path
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries (no movements -> line fetch skipped)
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      // RPC fallback returns prior IBs derived from historical journal lines
      {
        data: [
          { account_number: '1930', debit: 50000, credit: 0 },
          { account_number: '2440', debit: 0, credit: 50000 },
        ],
        error: null,
      },
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#IB 0 1930 50000.00')
    expect(output).toContain('#IB 0 2440 -50000.00')
    // UB = IB + period movements (zero this period), so #UB mirrors #IB
    expect(output).toContain('#UB 0 1930 50000.00')
    expect(output).toContain('#UB 0 2440 -50000.00')
  })

  it('reads #IB from explicit opening_balance_entry_id when set', async () => {
    // When opening_balance_entry_id is set, getOpeningBalances uses the
    // two-step entry-lines path (entry ownership check, then its lines)
    // instead of the RPC, so the queue serves those rows rather than RPC rows.
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: 'ob-entry-1' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries (no entries -> line fetch skipped)
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      // getOpeningBalances step 1: the OB entry itself (ownership check)
      { data: [{ id: 'ob-entry-1' }], error: null },
      // getOpeningBalances step 2: the explicit OB entry lines
      {
        data: [
          { account_number: '1930', debit_amount: 12000, credit_amount: 0 },
          { account_number: '2440', debit_amount: 0, credit_amount: 12000 },
        ],
        error: null,
      },
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#IB 0 1930 12000.00')
    expect(output).toContain('#IB 0 2440 -12000.00')
    expect(output).toContain('#UB 0 1930 12000.00')
    expect(output).toContain('#UB 0 2440 -12000.00')
  })

  it('excludes the OB entry from #VER output and #UB movement so a zeroed-out account gets #UB 0', async () => {
    // Regression: the OB entry was included in both getOpeningBalances (#IB)
    // and calculateBalances (movement), so its debit cancelled the real net
    // movement and left #UB = #IB for any account zeroed out during the year.
    //
    // Setup: 1933 opens at 96 466,59 (IB), is swept to 0 via a transfer to
    // 1930 during the year. The OB entry (id: 'ob-entry-1') is returned by
    // the journal_entries query because it lives in the same fiscal period.
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: 'ob-entry-1' }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null },   // accounts
      {
        // journal_entries (fetchAllRows): no embedded lines; stitched below
        data: [
          // The OB entry itself: must be excluded from movement/VER output
          {
            id: 'ob-entry-1',
            entry_date: '2024-01-01',
            voucher_number: 1,
            voucher_series: 'A',
            description: 'IB 2024',
            status: 'posted',
          },
          // A real transaction: account 1933 swept to 1930
          {
            id: 'e2',
            entry_date: '2024-08-07',
            voucher_number: 2,
            voucher_series: 'A',
            description: 'Stängning Bokio',
            status: 'posted',
          },
        ],
        error: null,
      },
      // journal_entry_lines (allLines): fetched by entry id via
      // fetchLinesByEntryIds; lines map back to entries by journal_entry_id.
      // The OB entry's lines (excluded from movement via obEntryId) and the
      // real transfer's lines both flow through here.
      {
        data: [
          { id: 'l1', journal_entry_id: 'ob-entry-1', account_number: '1933', debit_amount: 96466.59, credit_amount: 0, line_description: 'IB 1933', dimensions: {} },
          { id: 'l2', journal_entry_id: 'ob-entry-1', account_number: '2019', debit_amount: 0, credit_amount: 96466.59, line_description: null, dimensions: {} },
          { id: 'l3', journal_entry_id: 'e2', account_number: '1930', debit_amount: 96466.59, credit_amount: 0, line_description: null, dimensions: {} },
          { id: 'l4', journal_entry_id: 'e2', account_number: '1933', debit_amount: 0, credit_amount: 96466.59, line_description: null, dimensions: {} },
        ],
        error: null,
      },
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      // getOpeningBalances step 1: the OB entry itself (ownership check)
      { data: [{ id: 'ob-entry-1' }], error: null },
      // getOpeningBalances step 2: the explicit OB entry lines
      {
        data: [
          { account_number: '1933', debit_amount: 96466.59, credit_amount: 0 },
          { account_number: '2019', debit_amount: 0, credit_amount: 96466.59 },
        ],
        error: null,
      },
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    // IB recorded correctly
    expect(output).toContain('#IB 0 1933 96466.59')
    // 1933 was zeroed out: UB must be 0, not a repeat of IB
    expect(output).toContain('#UB 0 1933 0.00')
    // 1930 received the sweep: UB = 0 + 96466.59
    expect(output).toContain('#UB 0 1930 96466.59')
    // OB entry must NOT appear as a #VER block
    expect(output).not.toContain('"IB 2024"')
    // The real transfer entry must appear
    expect(output).toContain('"Stängning Bokio"')
  })
})

// Agent feedback seq 852586: the file wrote #RAR -1 but no #IB -1, #UB -1 or
// #RES -1, so an importing årsredovisning program read an empty prior year.
describe('generateSIEExport: previous year balances (#IB -1, #UB -1, #RES -1)', () => {
  // 2024 opens from the compute_prior_opening_balances fallback (no IB
  // pointer) over 2023's one voucher. It sells 500 on 3001, books 100 of
  // planenlig avskrivning (source_type year_end, NOT the closing) and is
  // closed by the resultatavslut e-close, which zeroes 3001 and 7832 into
  // 2099. 2025 opens from the IB entry that close created, and has one sale
  // of its own. The year -1 read goes through the trial balance in parallel
  // with other reads, so these books live in the in-memory ledger rather
  // than in an ordered result queue.
  const COMPANY = 'company-1'
  const entry = (id: string, period: string, date: string, extra: Record<string, unknown> = {}) => ({
    id, company_id: COMPANY, fiscal_period_id: period, entry_date: date, description: id,
    voucher_series: 'A', voucher_number: Number(id.replace(/\D/g, '')) || 1, status: 'posted',
    source_type: 'manual', reverses_id: null, correction_of_id: null, ...extra,
  })
  const line = (id: string, entryId: string, account: string, debit: number, credit: number) => ({
    id, journal_entry_id: entryId, account_number: account, debit_amount: debit, credit_amount: credit,
    line_description: null, dimensions: {},
  })
  function twoYearLedger() {
    return createLedgerFakeDb({
      companyId: COMPANY,
      tables: {
        fiscal_periods: [
          { id: 'period-0', company_id: COMPANY, period_start: '2023-01-01', period_end: '2023-12-31', opening_balance_entry_id: null, closing_entry_id: null, is_closed: false },
          { id: 'period-1', company_id: COMPANY, period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null, closing_entry_id: 'e-close', is_closed: true },
          { id: 'period-2', company_id: COMPANY, period_start: '2025-01-01', period_end: '2025-12-31', opening_balance_entry_id: 'ob-2025', closing_entry_id: null, is_closed: false },
        ],
        journal_entries: [
          entry('e-2023', 'period-0', '2023-06-01'),
          entry('e-sale', 'period-1', '2024-03-01'),
          entry('e-dep', 'period-1', '2024-12-31', { source_type: 'year_end' }),
          entry('e-close', 'period-1', '2024-12-31', { source_type: 'year_end' }),
          entry('ob-2025', 'period-2', '2025-01-01', { source_type: 'opening_balance' }),
          entry('e-2025', 'period-2', '2025-02-01', { description: 'Sale 2025' }),
        ],
        journal_entry_lines: [
          line('a1', 'e-2023', '1930', 1000, 0),
          line('a2', 'e-2023', '2081', 0, 1000),
          line('p1', 'e-sale', '1930', 500, 0),
          line('p2', 'e-sale', '3001', 0, 500),
          line('p3', 'e-dep', '7832', 100, 0),
          line('p4', 'e-dep', '1229', 0, 100),
          line('p5', 'e-close', '3001', 500, 0),
          line('p6', 'e-close', '7832', 0, 100),
          line('p7', 'e-close', '2099', 0, 400),
          line('o1', 'ob-2025', '1930', 1500, 0),
          line('o2', 'ob-2025', '2081', 0, 1000),
          line('o3', 'ob-2025', '1229', 0, 100),
          line('o4', 'ob-2025', '2099', 0, 400),
          line('y1', 'e-2025', '1930', 200, 0),
          line('y2', 'e-2025', '3001', 0, 200),
        ],
      },
    })
  }

  it.each([false, true])(
    'with exclude_year_end_closing=%s: #UB -1 equals #IB 0 for every balance account and #RES -1 keeps the depreciation',
    async (excludeClosing) => {
      const ledger = twoYearLedger()

      const output = await generateSIEExport(ledger.supabase as never, COMPANY, {
        ...baseOptions,
        fiscal_period_id: 'period-2',
        exclude_year_end_closing: excludeClosing,
      })
      const records = output.split('\r\n')

      expect(records).toContain('#RAR -1 20240101 20241231')
      expect(records).toContain('#IB -1 1930 1000.00')
      expect(records).toContain('#IB -1 2081 -1000.00')

      // IB/UB continuity: UB(year -1) = IB(year 0), account by account,
      // whatever the flag says (it shapes year 0 only).
      const ib0 = records.filter((r) => r.startsWith('#IB 0 '))
      expect(ib0).toHaveLength(4)
      for (const record of ib0) {
        const [, , account, amount] = record.split(' ')
        expect(records).toContain(`#UB -1 ${account} ${amount}`)
      }
      expect(records.filter((r) => r.startsWith('#UB -1 '))).toHaveLength(4)

      // The prior-year result before the resultatavslut: the sale AND the
      // year_end depreciation, not the zeros the closing leaves behind.
      expect(records).toContain('#RES -1 3001 -500.00')
      expect(records).toContain('#RES -1 7832 100.00')

      // The year -1 read is never narrowed by the flag: its trial balance
      // keeps every entry, and only the resultatavslut is taken out of #RES.
      const priorYearReads = ledger.supabase.rpc.mock.calls
        .filter(([name, args]) => name === 'get_trial_balance_aggregates' && args?.p_fiscal_period_id === 'period-1')
        .map(([, args]) => args?.p_closing_mode)
      expect(priorYearReads).toEqual(['include'])
      expect(ledger.supabase.rpc).toHaveBeenCalledWith('result_closing_entry_ids', {
        p_company_id: COMPANY,
        p_fiscal_period_id: 'period-1',
      })
    },
  )

  it('writes every balance item before the first #VER (SIE 4 record order)', async () => {
    const output = await generateSIEExport(twoYearLedger().supabase as never, COMPANY, {
      ...baseOptions,
      fiscal_period_id: 'period-2',
    })
    const records = output.split('\r\n')

    const firstVer = records.findIndex((r) => r.startsWith('#VER '))
    expect(firstVer).toBeGreaterThan(0)
    const balanceIdx = records
      .map((r, i) => (/^#(IB|UB|RES) (0|-1) /.test(r) ? i : -1))
      .filter((i) => i >= 0)
    expect(balanceIdx.length).toBeGreaterThan(0)
    expect(Math.max(...balanceIdx)).toBeLessThan(firstVer)
    // Grouped by record type: #IB, then #UB, then #RES.
    const kinds = balanceIdx.map((i) => records[i].split(' ')[0])
    expect(kinds).toEqual([...kinds].sort((a, b) => ['#IB', '#UB', '#RES'].indexOf(a) - ['#IB', '#UB', '#RES'].indexOf(b)))
    expect(records).toContain('#UB 0 1930 1700.00')
    expect(records).toContain('#RES 0 3001 -200.00')
  })

  // crm#1727: the export year closed by the resultatavslut e-close. #RES 0 is
  // the result before it (as #RES -1 already was), while #UB 0 and #VER keep
  // the closing as booked.
  it('writes #RES 0 of a closed year before the resultatavslut, keeping it in #UB and #VER', async () => {
    const ledger = twoYearLedger()

    const records = (await generateSIEExport(ledger.supabase as never, COMPANY, {
      ...baseOptions,
      fiscal_period_id: 'period-1',
    })).split('\r\n')

    expect(records).toContain('#RES 0 3001 -500.00')
    expect(records).toContain('#RES 0 7832 100.00')
    // The closing stays in the books' view: 2099 carries the result.
    expect(records).toContain('#UB 0 2099 -400.00')
    expect(records.some((r) => r.startsWith('#VER ') && r.endsWith('"e-close"'))).toBe(true)
    // The year's result in #RES equals what the closing moved to 2099.
    const resTotal = records
      .filter((r) => r.startsWith('#RES 0 '))
      .reduce((sum, r) => sum + Number(r.split(' ')[3]), 0)
    expect(Math.round(resTotal * 100) / 100).toBe(-400)
    expect(ledger.supabase.rpc).toHaveBeenCalledWith('result_closing_entry_ids', {
      p_company_id: COMPANY,
      p_fiscal_period_id: 'period-1',
    })
  })

  it('leaves #RES 0 as it was when the closed year is exported without its year-end entries', async () => {
    const records = (await generateSIEExport(twoYearLedger().supabase as never, COMPANY, {
      ...baseOptions,
      fiscal_period_id: 'period-1',
      exclude_year_end_closing: true,
    })).split('\r\n')

    expect(records).toContain('#RES 0 3001 -500.00')
    expect(records.some((r) => r.startsWith('#RES 0 7832 '))).toBe(false)
    expect(records.some((r) => r.endsWith('"e-close"'))).toBe(false)
  })

  it('does not look for a resultatavslut in an open year without an entry on its last day', async () => {
    const ledger = twoYearLedger()

    const records = (await generateSIEExport(ledger.supabase as never, COMPANY, {
      ...baseOptions,
      fiscal_period_id: 'period-2',
    })).split('\r\n')

    expect(records).toContain('#RES 0 3001 -200.00')
    expect(ledger.supabase.rpc).not.toHaveBeenCalledWith('result_closing_entry_ids', {
      p_company_id: COMPANY,
      p_fiscal_period_id: 'period-2',
    })
  })

  it('writes no year -1 records when there is no previous fiscal year', async () => {
    results = [
      { data: { id: 'period-1', period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      { data: null, error: null }, // prevPeriod
      { data: [], error: null }, // accounts
      { data: [], error: null }, // journal_entries
      { data: [], error: null }, // dimensions
      { data: [], error: null }, // dimension_values
      { data: [{ account_number: '1930', debit: 200, credit: 0 }, { account_number: '2081', debit: 0, credit: 200 }], error: null }, // RPC
    ]

    const output = await generateSIEExport(supabase, 'company-1', baseOptions)

    expect(output).toContain('#UB 0 1930 200.00')
    expect(output).not.toMatch(/^#(RAR|IB|UB|RES) -1 /m)
    expect(supabase.rpc).not.toHaveBeenCalledWith('result_closing_entry_ids', expect.anything())
  })
})

describe('generateSIEExport: a selection of dates and series (SIE 4I)', () => {
  // 2025 opens from an IB entry and has verifikat in three series. One is
  // reversed the month after by a storno in its own series, and the
  // resultatavslut is on the last day.
  const COMPANY = 'company-1'
  const entry = (id: string, series: string, number: number, date: string, extra: Record<string, unknown> = {}) => ({
    id, company_id: COMPANY, fiscal_period_id: 'period-2', entry_date: date, description: id,
    voucher_series: series, voucher_number: number, status: 'posted', source_type: 'manual',
    reverses_id: null, correction_of_id: null, ...extra,
  })
  const pair = (entryId: string, debit: string, credit: string, amount: number, dimensions: Record<string, string> = {}) => [
    { id: `${entryId}-d`, journal_entry_id: entryId, account_number: debit, debit_amount: amount, credit_amount: 0, line_description: null, dimensions },
    { id: `${entryId}-c`, journal_entry_id: entryId, account_number: credit, debit_amount: 0, credit_amount: amount, line_description: null, dimensions: {} },
  ]
  const ledger = () => createLedgerFakeDb({
    companyId: COMPANY,
    tables: {
      fiscal_periods: [
        { id: 'period-1', company_id: COMPANY, period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null, closing_entry_id: null, is_closed: false },
        { id: 'period-2', company_id: COMPANY, period_start: '2025-01-01', period_end: '2025-12-31', opening_balance_entry_id: 'ob', closing_entry_id: null, is_closed: false },
      ],
      chart_of_accounts: ['1510', '1930', '2099', '3001'].map((account_number) => ({
        company_id: COMPANY, account_number, account_name: `Konto ${account_number}`, is_active: true,
      })),
      journal_entries: [
        entry('ob', 'A', 1, '2025-01-01', { source_type: 'opening_balance' }),
        entry('jan-invoice', 'B', 1, '2025-01-31'),
        entry('feb-first', 'B', 2, '2025-02-01'),
        entry('feb-reversed', 'B', 3, '2025-02-28', { status: 'reversed' }),
        entry('feb-payment', 'C', 1, '2025-02-14'),
        entry('feb-manual', 'A', 2, '2025-02-15'),
        entry('mar-storno', 'B', 4, '2025-03-01', { reverses_id: 'feb-reversed' }),
        entry('feb-draft', 'B', 0, '2025-02-10', { status: 'draft' }),
        entry('close', 'A', 3, '2025-12-31', { source_type: 'year_end' }),
      ],
      journal_entry_lines: [
        ...pair('ob', '1930', '2099', 1000),
        ...pair('jan-invoice', '1510', '3001', 100),
        ...pair('feb-first', '1510', '3001', 200, { 6: 'P1' }),
        ...pair('feb-reversed', '1510', '3001', 300),
        ...pair('feb-payment', '1930', '1510', 100),
        ...pair('feb-manual', '1930', '3001', 50),
        ...pair('mar-storno', '3001', '1510', 300),
        ...pair('feb-draft', '1510', '3001', 9999),
        ...pair('close', '3001', '2099', 350),
      ],
    },
  })

  const exportYear = (selection: SIESelection | null, extra: Partial<SIEExportOptions> = {}) =>
    generateSIEExport(ledger().supabase as never, COMPANY, {
      ...baseOptions, fiscal_period_id: 'period-2', selection, ...extra,
    })

  /** Each #VER with its #TRANS block, as one string. */
  const vouchers = (file: string): string[] => file.match(/#VER [^\r]*\r\n\{[\s\S]*?\r\n\}/g) ?? []
  const names = (file: string) => vouchers(file).map((v) => v.match(/"([^"]*)"\r\n\{/)?.[1])

  it('holds the verifikat dated within the range, both ends included, in series and number order', async () => {
    const file = await exportYear({ from_date: '2025-02-01', to_date: '2025-02-28', voucher_series: null })
    expect(names(file)).toEqual(['feb-manual', 'feb-first', 'feb-reversed', 'feb-payment'])
  })

  it('holds only the chosen series', async () => {
    const february = { from_date: '2025-02-01', to_date: '2025-02-28' }
    expect(names(await exportYear({ ...february, voucher_series: ['B'] }))).toEqual(['feb-first', 'feb-reversed'])
    expect(names(await exportYear({ ...february, voucher_series: ['B', 'C'] })))
      .toEqual(['feb-first', 'feb-reversed', 'feb-payment'])
  })

  // SIE filformat 4C, section 6: a 4I file may hold no balance item.
  it('carries the header, the chart and the verifikat, and no balance or previous year', async () => {
    const file = await exportYear({ from_date: '2025-02-01', to_date: '2025-02-28', voucher_series: ['B'] })
    const records = file.split('\r\n')

    expect(records.filter((r) => /^#(IB|UB|RES|OIB|OUB|PSALDO|PBUDGET|BKOD) /.test(r))).toEqual([])
    expect(records.filter((r) => r.startsWith('#RAR '))).toEqual(['#RAR 0 20250101 20251231'])
    for (const record of ['#FLAGGA 0', '#FORMAT PC8', '#SIETYP 4', '#FNAMN "Test AB"', '#KONTO 1510 "Konto 1510"']) {
      expect(records).toContain(record)
    }
    // The object the one tagged line names is declared before it.
    const declared = records.indexOf('#OBJEKT 6 "P1" "P1"')
    expect(declared).toBeGreaterThan(-1)
    expect(declared).toBeLessThan(records.findIndex((r) => r.startsWith('#VER ')))
  })

  it('never writes the opening balance entry as a verifikat', async () => {
    expect(names(await exportYear({ from_date: '2025-01-01', to_date: '2025-01-31', voucher_series: null })))
      .toEqual(['jan-invoice'])
  })

  it('leaves the bokslut out of a selection that reaches the last day when asked to', async () => {
    const december = { from_date: '2025-12-01', to_date: '2025-12-31', voucher_series: null }
    expect(names(await exportYear(december))).toEqual(['close'])
    expect(names(await exportYear(december, { exclude_year_end_closing: true }))).toEqual([])
  })

  // The promise to a receiver that takes one month at a time: read together,
  // the files hold every verifikat of the complete file once, word for word.
  it.each([
    ['every series at once', [null]],
    ['one file per series', [['A'], ['B'], ['C']]],
  ])('gives the complete file back month by month, %s', async (_name, split) => {
    const complete = vouchers(await exportYear(null))
    expect(complete).toHaveLength(7)

    const parts: string[] = []
    for (let month = 1; month <= 12; month++) {
      const mm = String(month).padStart(2, '0')
      const last = new Date(Date.UTC(2025, month, 0)).getUTCDate()
      for (const voucher_series of split) {
        const file = await exportYear({ from_date: `2025-${mm}-01`, to_date: `2025-${mm}-${last}`, voucher_series })
        parts.push(...vouchers(file))
      }
    }
    expect(parts.sort()).toEqual(complete.sort())
  })
})

// An undone bokslut leaves its year_end entries reversed and a storno of each
// in the year. With exclude_year_end_closing the export dropped the reversed
// originals by source_type but kept their storno, so #VER, #UB and #RES carried
// the negation of a bokslut that, net, never happened.
describe('generateSIEExport: exclude_year_end_closing with an undone bokslut', () => {
  type Row = Record<string, unknown>

  // 2025: one sale (A1); a wrong cost reversed by an ordinary storno (A2, A3);
  // the bokslut depreciation J1, undone by its storno J2.
  const entries: Row[] = [
    { id: 'e-sale', entry_date: '2025-03-01', voucher_series: 'A', voucher_number: 1, description: 'Sale', status: 'posted', source_type: 'manual', reverses_id: null, correction_of_id: null },
    { id: 'e-wrong', entry_date: '2025-04-01', voucher_series: 'A', voucher_number: 2, description: 'Wrong cost', status: 'reversed', source_type: 'manual', reverses_id: null, correction_of_id: null },
    { id: 'e-wrong-storno', entry_date: '2025-04-02', voucher_series: 'A', voucher_number: 3, description: 'Storno A2', status: 'posted', source_type: 'storno', reverses_id: 'e-wrong', correction_of_id: null },
    { id: 'e-ye', entry_date: '2025-12-31', voucher_series: 'J', voucher_number: 1, description: 'Avskrivning', status: 'reversed', source_type: 'year_end', reverses_id: null, correction_of_id: null },
    { id: 'e-ye-storno', entry_date: '2025-12-31', voucher_series: 'J', voucher_number: 2, description: 'Storno J1', status: 'posted', source_type: 'storno', reverses_id: 'e-ye', correction_of_id: null },
  ]
  const line = (id: string, entry: string, account: string, debit: number, credit: number): Row => ({
    id, journal_entry_id: entry, account_number: account, debit_amount: debit, credit_amount: credit, line_description: null, dimensions: {},
  })
  const lines: Row[] = [
    line('l1', 'e-sale', '1930', 1000, 0),
    line('l2', 'e-sale', '3001', 0, 1000),
    line('l3', 'e-wrong', '6110', 50, 0),
    line('l4', 'e-wrong', '1930', 0, 50),
    line('l5', 'e-wrong-storno', '1930', 50, 0),
    line('l6', 'e-wrong-storno', '6110', 0, 50),
    line('l7', 'e-ye', '7832', 100, 0),
    line('l8', 'e-ye', '1229', 0, 100),
    line('l9', 'e-ye-storno', '1229', 100, 0),
    line('l10', 'e-ye-storno', '7832', 0, 100),
  ]

  // Applies the filters the export puts on journal_entries and
  // journal_entry_lines, so the test reads what the query would return. A
  // filter on a column the fixture rows do not carry (company_id) passes.
  function ledgerClient() {
    function builder(table: string) {
      const filters: Array<(row: Row) => boolean> = []
      let page: [number, number] | null = null
      let priorYearRead = false
      const has = (row: Row, col: string) => Object.prototype.hasOwnProperty.call(row, col)
      const b: Row = {}
      const add = (f: (row: Row) => boolean) => {
        filters.push(f)
        return b
      }
      b.select = () => b
      b.order = () => b
      b.limit = () => b
      b.lt = () => {
        priorYearRead = true
        return b
      }
      b.range = (from: number, to: number) => {
        page = [from, to]
        return b
      }
      b.eq = (col: string, val: unknown) => add((r) => !has(r, col) || r[col] === val)
      b.neq = (col: string, val: unknown) => add((r) => !has(r, col) || r[col] !== val)
      b.in = (col: string, vals: unknown[]) => add((r) => !has(r, col) || vals.includes(r[col]))
      b.not = (col: string, operator: string, list: string) => {
        const m = /^\((.*)\)$/.exec(list)
        if (operator !== 'in' || !m) throw new Error(`unsupported not(): ${col} ${operator} ${list}`)
        const ids = m[1].split(',')
        return add((r) => !ids.includes(String(r[col])))
      }
      b.single = async () => ({
        data: table === 'fiscal_periods' && !priorYearRead
          ? { id: 'period-2025', period_start: '2025-01-01', period_end: '2025-12-31', opening_balance_entry_id: null }
          : null,
        error: null,
      })
      // The previous fiscal year (resolvePreviousFiscalPeriod): none here.
      b.maybeSingle = async () => ({ data: null, error: null })
      b.then = (resolve: (v: unknown) => void) => {
        const source = table === 'journal_entries' ? entries : table === 'journal_entry_lines' ? lines : []
        const rows = source.filter((r) => filters.every((f) => f(r)))
        resolve({ data: page ? rows.slice(page[0], page[1] + 1) : rows, error: null })
      }
      return b
    }
    // year_end_chain_entry_ids on these books: the bokslut J1 (reversed) and
    // its storno J2.
    const yearEndIds = ['e-ye', 'e-ye-storno']
    return {
      from: vi.fn((table: string) => builder(table)),
      rpc: vi.fn(async (name: string, args?: Record<string, unknown>) => {
        if (name === 'acquire_sie_period_read') return { data: 'read-lease', error: null }
        if (name === 'year_end_chain_entry_ids') {
          expect(args).toEqual({ p_company_id: 'company-1', p_fiscal_period_id: 'period-2025' })
          return { data: yearEndIds, error: null }
        }
        return { data: [], error: null }
      }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
  }

  const options = { ...baseOptions, fiscal_period_id: 'period-2025', exclude_year_end_closing: true }

  it('drops the undone bokslut together with its storno', async () => {
    const records = (await generateSIEExport(ledgerClient(), 'company-1', options)).split('\r\n')

    expect(records.filter((r) => r.startsWith('#VER "J"'))).toEqual([])
    expect(records.some((r) => r.startsWith('#RES 0 7832 '))).toBe(false)
    expect(records.some((r) => r.startsWith('#UB 0 1229 '))).toBe(false)
  })

  it('keeps everything else, an ordinary storno pair included', async () => {
    const records = (await generateSIEExport(ledgerClient(), 'company-1', options)).split('\r\n')

    expect(records.filter((r) => r.startsWith('#VER '))).toEqual([
      '#VER "A" 1 20250301 "Sale"',
      '#VER "A" 2 20250401 "Wrong cost"',
      '#VER "A" 3 20250402 "Storno A2"',
    ])
    expect(records).toContain('#UB 0 1930 1000.00')
    expect(records).toContain('#RES 0 3001 -1000.00')
    expect(records).toContain('#RES 0 6110 0.00')
  })

  it('keeps the bokslut and its storno when the year-end entries are not excluded', async () => {
    const records = (await generateSIEExport(ledgerClient(), 'company-1', { ...options, exclude_year_end_closing: false })).split('\r\n')

    expect(records).toContain('#VER "J" 1 20251231 "Avskrivning"')
    expect(records).toContain('#VER "J" 2 20251231 "Storno J1"')
    expect(records).toContain('#RES 0 7832 0.00')
    expect(records).toContain('#UB 0 1229 0.00')
  })
})

// The CP437 file (#FORMAT PC8) the routes serve with encoding=cp437.
describe('encodeSIEToCP437', () => {
  const bytesOf = (text: string) => [...encodeSIEToCP437(text)]

  it('passes ASCII through unchanged', () => {
    expect(bytesOf('#VER "A" 1 20250101 "Hyra"')).toEqual([...Buffer.from('#VER "A" 1 20250101 "Hyra"', 'ascii')])
  })

  it('writes the Swedish letters on their CP437 bytes', () => {
    expect(bytesOf('åäöÅÄÖéü')).toEqual([0x86, 0x84, 0x94, 0x8f, 0x8e, 0x99, 0x82, 0x81])
  })

  // crm#1869: a "·" in a verifikat text came out as "?". Every character of
  // the code page has its byte; the anchors sit one or two per row of 16.
  it.each<[string, number]>([
    ['·', 0xfa],
    ['°', 0xf8],
    ['²', 0xfd],
    ['÷', 0xf6],
    ['ß', 0xe1],
    ['µ', 0xe6],
    ['█', 0xdb],
    ['─', 0xc4],
    ['│', 0xb3],
    ['½', 0xab],
    ['á', 0xa0],
    ['£', 0x9c],
    ['É', 0x90],
    ['Ç', 0x80],
    ['\u00A0', 0xff],
  ])('carries %s as byte %i', (char, byte) => {
    expect(bytesOf(char)).toEqual([byte])
  })

  it('writes "?" only for what the code page cannot represent', () => {
    expect(bytesOf('€')).toEqual([0x3f])
    expect(bytesOf('Hyra · mars € 10')).toEqual([
      ...Buffer.from('Hyra ', 'ascii'), 0xfa, ...Buffer.from(' mars ? 10', 'ascii'),
    ])
  })
})
