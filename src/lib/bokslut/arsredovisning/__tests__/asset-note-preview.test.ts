/**
 * The note on anläggningstillgångar for a year in which the register charged
 * an asset nothing, so that no avskrivning of it is posted. ÅRL 5 kap. 8 §
 * första stycket 4 asks for årets avskrivningar: there are none on a machine
 * written down to nothing the year before (ÅRL 4 kap. 4 and 5 §§), nor on one
 * that is taken into use the year after it was bought (K2 10.23: "Avskrivning
 * ska påbörjas det år tillgången tas i bruk", K3 17.18).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, bookInReportBooks, reportBooks } from '@/tests/fixtures/report-books'
import { buildCanonicalAnnualReport } from '../model'

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-02-01T10:00:00Z') })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

type Line = [account: string, debit: number, credit: number]

/** The post of a machine for 100 000 kr in the 2025 report of the fixture's aktiebolag, whose computer is the fixture's own. */
async function machinePost(
  framework: 'k2' | 'k3',
  machine: LedgerRow,
  posted: Record<string, number>,
  vouchers: Array<[date: string, description: string, lines: Line[]]>,
) {
  const tables = reportBooks('aktiebolag')
  tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: framework }))
  for (const [date, description, lines] of vouchers) bookInReportBooks(tables, { date, description, lines })
  const asset = (row: LedgerRow): LedgerRow => ({
    company_id: BOOKS_COMPANY_ID, user_id: 'user-1', acquisition_type: 'purchase', useful_life_months: 60, salvage_value: 0, depreciation_method: 'linear',
    disposed_at: null, disposed_proceeds: null, components: [], k3_components: null, value_adjustments: [], opening_accumulated_depreciation: 0,
    opening_depreciation_date: null, depreciation_start_date: null, created_at: '2023-01-01T12:00:00Z', ...row,
  })
  tables.assets = [
    asset({ id: 'as-computer', name: 'Dator', category: 'computer', acquisition_date: '2023-06-01', acquisition_cost: 5_000, bas_asset_account: '1220', bas_accumulated_account: '1229', bas_expense_account: '7832' }),
    asset({ id: 'as-machine', name: 'Svarv', category: 'machinery', acquisition_cost: 100_000, bas_asset_account: '1210', bas_accumulated_account: '1219', bas_expense_account: '7831', ...machine }),
  ]
  const schedule = (id: string, year: string, amount: number): LedgerRow => ({
    id: `ds-${id}-${year}`, asset_id: id, company_id: BOOKS_COMPANY_ID, fiscal_period_id: `fp-${year}`, planned_depreciation: amount, journal_entry_id: `je-${id}-${year}`,
  })
  tables.depreciation_schedules = [
    ...['2023', '2024', '2025'].map((year) => schedule('as-computer', year, 1_000)),
    ...Object.entries(posted).map(([year, amount]) => schedule('as-machine', year, amount)),
  ]
  const parts = (machine.components ?? []) as Array<ReturnType<typeof component>>
  tables.depreciation_schedule_components = Object.entries(posted).flatMap(([year, amount]) =>
    parts.map((part) => ({ schedule_id: `ds-as-machine-${year}`, component_id: part.id, company_id: BOOKS_COMPANY_ID, amount: (amount * part.cost) / 100_000 })),
  )
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
    generatedAt: '2026-02-01T10:00:00.000Z',
    todayIso: '2026-02-01',
  })
  const note = model.report.noter.find((entry) => entry.title === 'Anläggningstillgångar')!
  const table = note.fixedAssets!.find((entry) => entry.post === 'MaskinerAndraTekniskaAnlaggningar')!
  return {
    rows: Object.fromEntries(table.blocks.flatMap((block) => block.rows.map((row) => [row.key, row.amount]))),
    carrying: table.carrying,
    told: [...(model.report.errors ?? []), ...model.report.warnings].filter((message) => message.includes('nläggningsnot')),
  }
}

const component = (id: string, cost: number, acquisitionDate: string, startDate: string | null = null) => ({
  id, asset_id: 'as-machine', name: id, cost, useful_life_months: 60, salvage_value: 0, acquisition_date: acquisitionDate, depreciation_start_date: startDate,
  opening_accumulated_depreciation: 0, opening_depreciation_date: null, replaces_component_id: null, derecognised_at: null,
  derecognition_journal_entry_id: null, derecognition_depreciation: 0, sort_order: 0, created_at: '2023-01-01T12:00:00Z',
})
/** The machine as its components. A company that went from K3 back to K2 still has them. */
const of = (...components: Array<ReturnType<typeof component>>) => ({
  components,
  k3_components: components.map((row) => ({ component_id: row.id, name: row.name, cost: row.cost, useful_life_months: row.useful_life_months, salvage_value: 0 })),
})
const writtenDown = (amount: number, componentId: string | null = null) => ({
  id: `va-${componentId}`, asset_id: 'as-machine', component_id: componentId, kind: 'impairment', adjustment_date: '2024-12-31', amount,
  accumulated_account: '1218', journal_entry: { status: 'posted' },
})

describe.each(['k2', 'k3'] as const)('%s: the note in a year the register charged an asset nothing', (framework) => {
  it.each<[string, LedgerRow]>([
    ['a machine', { value_adjustments: [writtenDown(60_000)] }],
    ['a machine of two components', {
      ...of(component('stativ', 75_000, '2023-01-01'), component('spindel', 25_000, '2023-01-01')),
      value_adjustments: [writtenDown(45_000, 'stativ'), writtenDown(15_000, 'spindel')],
    }],
  ])('has no avskrivning on %s written down to nothing the year before, and can be locked', async (_, machine) => {
    const post = await machinePost(
      framework,
      { acquisition_date: '2023-01-01', ...machine },
      { 2023: 20_000, 2024: 20_000 },
      [
        ['2023-01-01', 'Köp av svarv', [['1210', 100_000, 0], ['1930', 0, 100_000]]],
        ['2023-12-31', 'Avskrivning', [['7831', 20_000, 0], ['1219', 0, 20_000]]],
        ['2024-12-31', 'Avskrivning', [['7831', 20_000, 0], ['1219', 0, 20_000]]],
        ['2024-12-31', 'Nedskrivning', [['7730', 60_000, 0], ['1218', 0, 60_000]]],
      ],
    )
    expect(post).toEqual({
      rows: {
        'cost.opening': 100_000,
        'cost.closing': 100_000,
        'depreciation.opening': 40_000,
        'depreciation.closing': 40_000,
        'impairment.opening': 60_000,
        'impairment.closing': 60_000,
      },
      carrying: 0,
      told: [],
    })
  })

  it.each<[string, LedgerRow]>([
    ['a machine', { depreciation_start_date: '2026-01-15' }],
    ['a machine of one component', of(component('svarv', 100_000, '2025-07-01', '2026-01-15'))],
  ])('has no avskrivning on %s bought in the year and taken into use the year after', async (_, machine) => {
    const post = await machinePost(framework, { acquisition_date: '2025-07-01', ...machine }, {}, [
      ['2025-07-01', 'Köp av svarv', [['1210', 100_000, 0], ['1930', 0, 100_000]]],
    ])
    expect(post).toEqual({ rows: { 'cost.opening': 0, 'cost.inkop': 100_000, 'cost.closing': 100_000 }, carrying: 100_000, told: [] })
  })

  it('opens at nothing written off the year the machine is taken into use', async () => {
    const post = await machinePost(framework, { acquisition_date: '2024-11-01', depreciation_start_date: '2025-01-01' }, { 2025: 20_000 }, [
      ['2024-11-01', 'Köp av svarv', [['1210', 100_000, 0], ['1930', 0, 100_000]]],
      ['2025-12-31', 'Avskrivning', [['7831', 20_000, 0], ['1219', 0, 20_000]]],
    ])
    expect(post).toEqual({
      rows: { 'cost.opening': 100_000, 'cost.closing': 100_000, 'depreciation.opening': 0, 'depreciation.arets': 20_000, 'depreciation.closing': 20_000 },
      carrying: 80_000,
      told: [],
    })
  })
})
