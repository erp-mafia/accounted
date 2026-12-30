/**
 * Dimensions PR4: the shared `dimensions` filter arg on the report tools
 * (gnubok_get_trial_balance / gnubok_get_income_statement /
 * gnubok_get_general_ledger).
 *
 * The report generators are mocked; what is under test is the MCP layer:
 * resolve-don't-select (names → registry codes via the real
 * resolveDimensionBags against a queued supabase mock), the options handoff
 * to each generator, and the dimension_filter / dimension_resolutions echoes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { generateIncomeStatement } from '@/lib/reports/income-statement'
import { MAX_DIMENSION_FILTER_CODES } from '@/lib/reports/dimension-filter'
import { generateGeneralLedger } from '@/lib/reports/general-ledger'
import { tools } from '../server'

vi.mock('@/lib/reports/trial-balance', () => ({ generateTrialBalance: vi.fn() }))
vi.mock('@/lib/reports/income-statement', () => ({ generateIncomeStatement: vi.fn() }))
vi.mock('@/lib/reports/general-ledger', () => ({ generateGeneralLedger: vi.fn() }))

const trialBalance = tools.find((t) => t.name === 'gnubok_get_trial_balance')!
const incomeStatement = tools.find((t) => t.name === 'gnubok_get_income_statement')!
const generalLedger = tools.find((t) => t.name === 'gnubok_get_general_ledger')!

const mockTrialBalance = vi.mocked(generateTrialBalance)
const mockIncomeStatement = vi.mocked(generateIncomeStatement)
const mockGeneralLedger = vi.mocked(generateGeneralLedger)

const PERIOD_ROW = {
  id: 'fp-1',
  name: '2026',
  period_start: '2026-01-01',
  period_end: '2026-12-31',
}

/** Registry fixtures matching dimension-tools.test.ts conventions. */
function enqueueRegistry(enqueue: (r: { data?: unknown; error?: unknown }) => void, moreValues: unknown[] = []) {
  enqueue({ data: { dimensions_enabled: true }, error: null }) // company_settings
  enqueue({ data: null, error: null }) // ensure_company_dimensions rpc
  enqueue({
    data: [
      { id: 'dim-6', sie_dim_no: 6, name: 'Projekt', resets_annually: false, is_system: true, is_active: true, sort_order: 20 },
    ],
    error: null,
  })
  enqueue({
    data: [
      { id: 'v1', dimension_id: 'dim-6', code: 'P001', name: 'Villa Almgren takrenovering', is_active: true, start_date: null, end_date: null },
      ...moreValues,
    ],
    error: null,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('report tools declare the dimensions filter arg', () => {
  it('is a map to one value on the trial balance and income statement, and to one or a list on the general ledger', () => {
    const oneOrList = { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] }
    for (const [tool, value] of [
      [trialBalance, { type: 'string' }],
      [incomeStatement, { type: 'string' }],
      [generalLedger, oneOrList],
    ] as const) {
      const props = (tool.inputSchema as { properties: Record<string, { type?: string; additionalProperties?: unknown }> }).properties
      expect(props.dimensions, tool.name).toBeDefined()
      expect(props.dimensions.type, tool.name).toBe('object')
      expect(props.dimensions.additionalProperties, tool.name).toEqual(value)
    }
  })

  it('echo fields are declared but never required', () => {
    for (const tool of [trialBalance, incomeStatement, generalLedger]) {
      const schema = tool.outputSchema as { properties?: Record<string, unknown>; required?: string[] }
      expect(schema.properties?.dimension_filter, tool.name).toBeDefined()
      expect(schema.properties?.dimension_resolutions, tool.name).toBeDefined()
      expect(schema.required ?? [], tool.name).not.toContain('dimension_filter')
      expect(schema.required ?? [], tool.name).not.toContain('dimension_resolutions')
    }
  })
})

describe('gnubok_get_trial_balance: dimensions filter', () => {
  it('resolves a value NAME to its registry code, filters, and echoes both', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD_ROW, error: null }) // period info
    enqueueRegistry(enqueue)
    mockTrialBalance.mockResolvedValueOnce({ rows: [], totalDebit: 0, totalCredit: 0 } as never)

    const result = (await trialBalance.execute(
      { period_id: 'fp-1', dimensions: { '6': 'villa almgren tak' } },
      'company-1',
      'user-1',
      supabase as never,
    )) as {
      dimension_filter?: Record<string, string>
      dimension_resolutions?: Array<{ resolved_code: string; input: string }>
    }

    expect(mockTrialBalance).toHaveBeenCalledWith(supabase, 'company-1', 'fp-1', {
      closingEntry: 'include',
      dimensions: { '6': 'P001' },
    })
    expect(result.dimension_filter).toEqual({ '6': 'P001' })
    expect(result.dimension_resolutions).toHaveLength(1)
    expect(result.dimension_resolutions![0]).toMatchObject({
      input: 'villa almgren tak',
      resolved_code: 'P001',
    })
  })

  it('passes undefined options and omits echoes when no filter is given', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD_ROW, error: null })
    mockTrialBalance.mockResolvedValueOnce({ rows: [], totalDebit: 0, totalCredit: 0 } as never)

    const result = (await trialBalance.execute(
      { period_id: 'fp-1' },
      'company-1',
      'user-1',
      supabase as never,
    )) as Record<string, unknown>

    expect(mockTrialBalance).toHaveBeenCalledWith(supabase, 'company-1', 'fp-1', {
      closingEntry: 'include',
    })
    expect(result).not.toHaveProperty('dimension_filter')
    expect(result).not.toHaveProperty('dimension_resolutions')
    expect(result).not.toHaveProperty('partial_view')
    // Zero registry queries when nothing is tagged.
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('discloses a filtered saldobalans as a partial view: IB scoped to the value, and is_balanced says nothing', async () => {
    // A project's costs carry the tag, the bank line that paid them does
    // not: the filtered rows are one-sided and the IB is only the value's
    // tagged IB lines (#3313), so the answer must not read as the company's
    // saldobalans or as an integrity failure.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD_ROW, error: null }) // period info
    enqueue({ data: { dimensions_enabled: false }, error: null }) // company_settings: free-text passthrough
    mockTrialBalance.mockResolvedValueOnce({
      rows: [
        { account_number: '5010', account_name: 'Lokalhyra', period_debit: 8000, period_credit: 0, closing_debit: 8000, closing_credit: 0 },
      ],
      totalDebit: 8000,
      totalCredit: 0,
      isBalanced: false,
    } as never)

    const result = (await trialBalance.execute(
      { period_id: 'fp-1', dimensions: { '6': 'P001' } },
      'company-1',
      'user-1',
      supabase as never,
    )) as { is_balanced: boolean; partial_view?: Record<string, unknown> }

    expect(result.is_balanced).toBe(false)
    expect(result.partial_view).toEqual({
      complete: false,
      disclosure: 'Filtrerad (dimension 6: P001), inte en fullständig rapport',
      opening_balances: 'dimension_scoped',
      opening_balances_included: true,
      is_balanced_meaningful: false,
    })
  })

  it('declares partial_view in its output schema without requiring it, and says so in the description', () => {
    const schema = trialBalance.outputSchema as { properties?: Record<string, unknown>; required?: string[] }
    expect(schema.properties?.partial_view).toBeDefined()
    expect(schema.required ?? []).not.toContain('partial_view')
    expect(trialBalance.description).toMatch(/partial_view/)
  })

  it('lets DimensionResolutionError propagate with the create-first hint', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD_ROW, error: null })
    enqueueRegistry(enqueue)

    await expect(
      trialBalance.execute(
        { period_id: 'fp-1', dimensions: { '6': 'Bryggeriet ombyggnad' } },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/Okänt projekt[\s\S]*gnubok_create_dimension_value/)
    expect(mockTrialBalance).not.toHaveBeenCalled()
  })
})

describe('gnubok_get_income_statement: dimensions filter', () => {
  it('accepts an exact code without echoing resolutions', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD_ROW, error: null }) // period info
    enqueueRegistry(enqueue)
    mockIncomeStatement.mockResolvedValueOnce({ net_result: 42 } as never)

    const result = (await incomeStatement.execute(
      { period_id: 'fp-1', dimensions: { '6': 'P001' } },
      'company-1',
      'user-1',
      supabase as never,
    )) as {
      net_result: number
      period: { start: string; end: string }
      dimension_filter?: Record<string, string>
      dimension_resolutions?: unknown
    }

    expect(mockIncomeStatement).toHaveBeenCalledWith(supabase, 'company-1', 'fp-1', {
      dimensions: { '6': 'P001' },
    })
    expect(result.net_result).toBe(42)
    expect(result.period).toEqual({ start: '2026-01-01', end: '2026-12-31' })
    expect(result.dimension_filter).toEqual({ '6': 'P001' })
    // Exact code match is not a resolution: no echo.
    expect(result.dimension_resolutions).toBeUndefined()
  })
})

describe('gnubok_get_general_ledger: dimensions filter', () => {
  it('passes the bag through verbatim when dimensions_enabled is false (free-text passthrough)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD_ROW, error: null }) // period info
    enqueue({ data: { dimensions_enabled: false }, error: null }) // company_settings
    mockGeneralLedger.mockResolvedValueOnce({ accounts: [] } as never)

    const result = (await generalLedger.execute(
      { period_id: 'fp-1', dimensions: { '6': 'fritext-projekt' } },
      'company-1',
      'user-1',
      supabase as never,
    )) as { dimension_filter?: Record<string, string> }

    expect(mockGeneralLedger).toHaveBeenCalledWith(supabase, 'company-1', 'fp-1', undefined, undefined, {
      dimensions: { '6': 'fritext-projekt' },
    })
    expect(result.dimension_filter).toEqual({ '6': 'fritext-projekt' })
    // Disabled → no ensure RPC, no registry reads.
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})

describe('gnubok_get_general_ledger: several values of a dimension', () => {
  const OFFICE_MOVE = { id: 'v2', dimension_id: 'dim-6', code: 'P002', name: 'Kontorsflytt', is_active: true, start_date: null, end_date: null }

  function setup() {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD_ROW, error: null }) // period info
    enqueueRegistry(enqueue, [OFFICE_MOVE])
    mockGeneralLedger.mockResolvedValueOnce({ accounts: [] } as never)
    const read = (dimensions: unknown) =>
      generalLedger.execute({ period_id: 'fp-1', dimensions }, 'company-1', 'user-1', supabase as never) as Promise<{
        dimension_filter?: Record<string, string | string[]>
        dimension_resolutions?: Array<{ resolved_code: string; input: string }>
      }>
    return { supabase, read }
  }

  it('resolves each value of a list and reads the ledger of them together', async () => {
    const { supabase, read } = setup()
    const result = await read({ '6': ['P001', 'kontorsflytt'] })

    expect(mockGeneralLedger).toHaveBeenCalledWith(supabase, 'company-1', 'fp-1', undefined, undefined, {
      dimensions: { '6': ['P001', 'P002'] },
    })
    expect(result.dimension_filter).toEqual({ '6': ['P001', 'P002'] })
    expect(result.dimension_resolutions).toMatchObject([{ input: 'kontorsflytt', resolved_code: 'P002' }])
  })

  it('reads a value named twice once, as that value alone', async () => {
    const { supabase, read } = setup()
    const result = await read({ '6': ['P002', 'Kontorsflytt'] })

    expect(mockGeneralLedger).toHaveBeenCalledWith(supabase, 'company-1', 'fp-1', undefined, undefined, {
      dimensions: { '6': 'P002' },
    })
    expect(result.dimension_filter).toEqual({ '6': 'P002' })
  })

  it('refuses the whole list when one value is unknown', async () => {
    const { read } = setup()
    await expect(read({ '6': ['P001', 'Bryggeriet ombyggnad'] })).rejects.toThrow(/Okänt projekt[\s\S]*gnubok_create_dimension_value/)
    expect(mockGeneralLedger).not.toHaveBeenCalled()
  })

  // Never read as no filter, which is the whole company's ledger.
  it.each([
    ['an empty list', { '6': [] }],
    ['a blank value', { '6': ['P001', ' '] }],
    ['more values than a report takes', { '6': Array.from({ length: MAX_DIMENSION_FILTER_CODES + 1 }, (_, i) => `P${i}`) }],
    ['more combinations than a report takes', { '1': ['A', 'B'], '6': ['1', '2', '3', '4', '5', '6'] }],
  ])('refuses %s', async (_label, dimensions) => {
    const { supabase, read } = setup()
    await expect(read(dimensions)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(mockGeneralLedger).not.toHaveBeenCalled()
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})
