/**
 * The K3 note on anläggningstillgångar for a building whose components change
 * (K3 17.5: utgifter för utbyte och tillkommande nya komponenter räknas in;
 * 17.21 and 17.21A: den utbytta tas bort), over the in-memory ledger. ÅRL 5
 * kap. 8 § första stycket asks for the anskaffningsvärde, tillkommande och
 * avgående tillgångar and årets avskrivningar per post, and the year opens on
 * last year's utgående balans (ÅRL 2 kap. 4 § första stycket 7).
 *
 * The vouchers and the charges are what the register books
 * (component-service.ts, component-depreciation.ts); every expected figure is
 * worked out from them by hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, bookInReportBooks, reportBooks } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { buildCanonicalAnnualReport } from '../model'

const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01' }

interface Part {
  id: string
  cost: number
  /** Useful life in months. */
  life: number
  acquired?: string
  replaces?: string
  /** Derecognised on the day, with the depreciation its voucher charged up to it. */
  gone?: { at: string; charged: number }
}

/** One posted year: what each component was charged in it. */
type Charges = Record<string, Record<string, number>>

const HOUSE = 'as-house'

/**
 * The fixture's aktiebolag under K3 with a computer (its 1 000 kr a year is
 * the fixture's own depreciation) and an office building bought on 1 January
 * 2023, registered per component as the database keeps it: the asset row's
 * cost is the sum of the components active today
 * (sync_asset_components_projection).
 */
function books(input: {
  parts: Part[]
  charges: Charges
  vouchers?: Array<Parameters<typeof bookInReportBooks>[1]>
  acquisitionType?: string
}): Record<string, LedgerRow[]> {
  const tables = reportBooks('aktiebolag')
  tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: 'k3' }))
  const original = input.parts.filter((part) => !part.acquired)
  bookInReportBooks(tables, {
    date: '2023-01-01',
    description: 'Köp av kontorshus',
    lines: [['1110', original.reduce((sum, part) => sum + part.cost, 0), 0], ['2350', 0, original.reduce((sum, part) => sum + part.cost, 0)]],
  })
  for (const voucher of input.vouchers ?? []) bookInReportBooks(tables, voucher)

  const asset = (row: LedgerRow): LedgerRow => ({
    company_id: BOOKS_COMPANY_ID, user_id: 'user-1', acquisition_type: 'purchase', salvage_value: 0, depreciation_method: 'linear',
    disposed_at: null, disposed_proceeds: null, components: [], k3_components: null, value_adjustments: [],
    opening_accumulated_depreciation: 0, opening_depreciation_date: null, depreciation_start_date: null, ...row,
  })
  const components = input.parts.map((part, index) => ({
    id: part.id, asset_id: HOUSE, company_id: BOOKS_COMPANY_ID, name: part.id, cost: part.cost, useful_life_months: part.life, salvage_value: 0,
    acquisition_date: part.acquired ?? '2023-01-01', depreciation_start_date: null, opening_accumulated_depreciation: 0, opening_depreciation_date: null,
    replaces_component_id: part.replaces ?? null, derecognised_at: part.gone?.at ?? null, derecognition_journal_entry_id: part.gone ? 'je-gone' : null,
    derecognition_depreciation: part.gone?.charged ?? 0, sort_order: index, created_at: '2023-01-01T12:00:00Z',
  }))
  const active = components.filter((component) => component.derecognised_at === null)
  tables.assets = [
    asset({ id: 'as-computer', name: 'Dator', category: 'computer', acquisition_date: '2023-06-01', acquisition_cost: 5_000, useful_life_months: 60, bas_asset_account: '1220', bas_accumulated_account: '1229', bas_expense_account: '7832' }),
    asset({
      id: HOUSE, name: 'Kontorshus', category: 'building', acquisition_date: '2023-01-01', acquisition_type: input.acquisitionType ?? 'purchase',
      acquisition_cost: active.reduce((sum, component) => sum + component.cost, 0), useful_life_months: 1200,
      bas_asset_account: '1110', bas_accumulated_account: '1119', bas_expense_account: '7821', components,
      k3_components: active.map((component) => ({ component_id: component.id, name: component.name, cost: component.cost, useful_life_months: component.useful_life_months, salvage_value: 0 })),
    }),
  ]
  tables.depreciation_schedules = ['2023', '2024', '2025'].map((year) => ({
    id: `ds-computer-${year}`, company_id: BOOKS_COMPANY_ID, asset_id: 'as-computer', fiscal_period_id: `fp-${year}`, planned_depreciation: 1_000, journal_entry_id: 'je-fixture',
  }))
  tables.depreciation_schedule_components = []
  for (const [year, perPart] of Object.entries(input.charges)) {
    const amount = Object.values(perPart).reduce((sum, charged) => sum + charged, 0)
    const id = bookInReportBooks(tables, { date: `${year}-12-31`, description: `Avskrivning Kontorshus ${year}`, lines: [['7821', amount, 0], ['1119', 0, amount]], source_type: 'system' })
    tables.depreciation_schedules.push({ id: `ds-house-${year}`, company_id: BOOKS_COMPANY_ID, asset_id: HOUSE, fiscal_period_id: `fp-${year}`, planned_depreciation: amount, journal_entry_id: id })
    for (const [component, charged] of Object.entries(perPart)) {
      tables.depreciation_schedule_components.push({ schedule_id: `ds-house-${year}`, component_id: component, company_id: BOOKS_COMPANY_ID, amount: charged })
    }
  }
  return tables
}

/** The post Byggnader och mark of the year's note, the balance sheet's figure for it and what the iXBRL document tags. */
async function buildingsNote(tables: Record<string, LedgerRow[]>, period = 'fp-2025') {
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, period, OPTIONS)
  const note = model.report.noter.find((entry) => entry.title === 'Anläggningstillgångar')!
  const table = note.fixedAssets!.find((entry) => entry.post === 'ByggnaderMark')!
  const { xhtml } = generateIxbrlDocument(model.ixbrl!)
  const tagged = Object.fromEntries(
    [...xhtml.matchAll(/<ix:nonFraction ([^>]*)>([^<]*)<\/ix:nonFraction>/g)].flatMap(([, attributes, value]) => {
      const name = /name="se-gen-base:(ByggnaderMark\w*Anskaffningsvarden\w*)"/.exec(attributes)?.[1]
      return name ? [[`${name} ${/contextRef="([^"]+)"/.exec(attributes)?.[1]}`, value.replace(/\s/g, '')]] : []
    }),
  )
  return {
    rows: Object.fromEntries(table.blocks.flatMap((block) => block.rows.map((row) => [row.key, row.amount]))),
    carrying: table.carrying,
    balanceSheet: model.report.balansrakning.assets.find((row) => row.label === 'Byggnader och mark')?.current,
    issues: model.validation.issues.filter((issue) => issue.message.includes('nläggningsnot')).map((issue) => issue.message),
    tagged,
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

// Stomme 2 000 000 over 100 years: 20 000 a year. Tak 300 000 over 20 years:
// 15 000 a year.
const STOMME: Part = { id: 'co-stomme', cost: 2_000_000, life: 1200 }
const TAK: Part = { id: 'co-tak', cost: 300_000, life: 240 }
const FULL_YEAR = { 'co-stomme': 20_000, 'co-tak': 15_000 }

/** The roof taken off the books on the day: 7 479 written off in the year, 37 479 in all, the rest a loss. */
const roofReplaced = (date: string) => [
  {
    date,
    description: 'Utbyte av komponent: Kontorshus, Tak',
    lines: [['7821', 7_479, 0], ['1119', 0, 7_479], ['1119', 37_479, 0], ['1110', 0, 300_000], ['7972', 262_521, 0]] as Array<[string, number, number]>,
    source_type: 'system',
  },
  { date, description: 'Nytt tak', lines: [['1110', 450_000, 0], ['1930', 0, 450_000]] as Array<[string, number, number]> },
]

describe('the K3 note on a building whose components change', () => {
  it('shows a replaced roof as gone and the new one as bought in the year of the replacement', async () => {
    const note = await buildingsNote(books({
      parts: [STOMME, { ...TAK, gone: { at: '2025-07-01', charged: 7_479 } }, { id: 'co-nytt-tak', cost: 450_000, life: 240, acquired: '2025-07-01', replaces: 'co-tak' }],
      charges: { 2023: FULL_YEAR, 2024: FULL_YEAR, 2025: { 'co-stomme': 20_000, 'co-nytt-tak': 11_342 } },
      vouchers: roofReplaced('2025-07-01'),
    }))
    expect(note.rows).toEqual({
      'cost.opening': 2_300_000,
      'cost.inkop': 450_000,
      'cost.forsaljningar': 300_000,
      'cost.closing': 2_450_000,
      'depreciation.opening': 70_000,
      // Off with the roof: 2 x 15 000 and the 7 479 up to the day.
      'depreciation.forsaljningar': 37_479,
      'depreciation.arets': 20_000 + 11_342 + 7_479,
      'depreciation.closing': 71_342,
    })
    expect(note.carrying).toBe(2_378_658)
    expect(note.balanceSheet).toBe(2_378_658)
    expect(note.issues).toEqual([])
    expect(note.tagged).toEqual({
      'ByggnaderMarkAnskaffningsvarden balans1': '2300000',
      'ByggnaderMarkAnskaffningsvarden balans0': '2450000',
      'ByggnaderMarkForandringAnskaffningsvardenInkop period0': '450000',
      'ByggnaderMarkForandringAnskaffningsvardenForsaljningarUtrangeringar period0': '300000',
    })
  })

  it('opens the year after a replacement on what the replaced year closed with', async () => {
    const note = await buildingsNote(books({
      // 285 000 left over 228 months: 7 500 for the half year to 1 July 2024, a leap year.
      parts: [STOMME, { ...TAK, gone: { at: '2024-07-01', charged: 7_500 } }, { id: 'co-nytt-tak', cost: 450_000, life: 240, acquired: '2024-07-01', replaces: 'co-tak' }],
      charges: { 2023: FULL_YEAR, 2024: { 'co-stomme': 20_000, 'co-nytt-tak': 11_311 }, 2025: { 'co-stomme': 20_000, 'co-nytt-tak': 22_497 } },
      vouchers: [
        {
          date: '2024-07-01',
          description: 'Utbyte av komponent: Kontorshus, Tak',
          lines: [['7821', 7_500, 0], ['1119', 0, 7_500], ['1119', 22_500, 0], ['1110', 0, 300_000], ['7972', 277_500, 0]],
          source_type: 'system',
        },
        { date: '2024-07-01', description: 'Nytt tak', lines: [['1110', 450_000, 0], ['1930', 0, 450_000]] },
      ],
    }))
    expect(note.rows).toEqual({
      'cost.opening': 2_450_000,
      'cost.closing': 2_450_000,
      'depreciation.opening': 2 * 20_000 + 11_311,
      'depreciation.arets': 42_497,
      'depreciation.closing': 93_808,
    })
    expect([note.carrying, note.balanceSheet]).toEqual([2_356_192, 2_356_192])
    expect(note.issues).toEqual([])
  })

  it('reads a year before the replacement with the roof it had then', async () => {
    const note = await buildingsNote(books({
      parts: [STOMME, { ...TAK, gone: { at: '2025-07-01', charged: 7_479 } }, { id: 'co-nytt-tak', cost: 450_000, life: 240, acquired: '2025-07-01', replaces: 'co-tak' }],
      charges: { 2023: FULL_YEAR, 2024: FULL_YEAR, 2025: { 'co-stomme': 20_000, 'co-nytt-tak': 11_342 } },
      vouchers: roofReplaced('2025-07-01'),
    }), 'fp-2024')
    expect(note.rows).toEqual({
      'cost.opening': 2_300_000,
      'cost.closing': 2_300_000,
      'depreciation.opening': 35_000,
      'depreciation.arets': 35_000,
      'depreciation.closing': 70_000,
    })
    expect([note.carrying, note.balanceSheet]).toEqual([2_230_000, 2_230_000])
    expect(note.issues).toEqual([])
  })

  it('shows a new part as bought in the year it came, also on a building that came in a fusion the same year', async () => {
    const lift: Part = { id: 'co-hiss', cost: 400_000, life: 300, acquired: '2023-07-01' }
    const tables = books({
      parts: [STOMME, TAK, lift],
      // 184 of the first year's 365 days: 8 066 of 16 000, and what is left over the days left.
      charges: { 2023: { ...FULL_YEAR, 'co-hiss': 8_066 }, 2024: { ...FULL_YEAR, 'co-hiss': 15_997 }, 2025: { ...FULL_YEAR, 'co-hiss': 15_997 } },
      vouchers: [{ date: '2023-07-01', description: 'Ny hiss', lines: [['1110', 400_000, 0], ['1930', 0, 400_000]] }],
      acquisitionType: 'merger',
    })
    expect((await buildingsNote(tables, 'fp-2023')).rows).toEqual({
      'cost.opening': 0,
      'cost.inkop': 400_000,
      'cost.fusion': 2_300_000,
      'cost.closing': 2_700_000,
      'depreciation.opening': 0,
      'depreciation.arets': 43_066,
      'depreciation.closing': 43_066,
    })
    const note = await buildingsNote(tables)
    expect(note.rows).toMatchObject({ 'cost.opening': 2_700_000, 'cost.closing': 2_700_000, 'depreciation.opening': 43_066 + 50_997 })
    expect([note.carrying, note.balanceSheet]).toEqual([2_554_940, 2_554_940])
  })

  it('lets the year be locked when another asset has been written down', async () => {
    const tables = books({
      parts: [STOMME, { ...TAK, gone: { at: '2025-07-01', charged: 7_479 } }, { id: 'co-nytt-tak', cost: 450_000, life: 240, acquired: '2025-07-01', replaces: 'co-tak' }],
      charges: { 2023: FULL_YEAR, 2024: FULL_YEAR, 2025: { 'co-stomme': 20_000, 'co-nytt-tak': 11_342 } },
      vouchers: [
        ...roofReplaced('2025-07-01'),
        { date: '2023-01-01', description: 'Köp av tomt', lines: [['1130', 500_000, 0], ['2350', 0, 500_000]] },
        { date: '2024-12-31', description: 'Nedskrivning av tomt', lines: [['7720', 100_000, 0], ['1118', 0, 100_000]] },
      ],
    })
    tables.assets.push({
      ...tables.assets[0], id: 'as-plot', name: 'Tomt', category: 'land', acquisition_date: '2023-01-01', acquisition_cost: 500_000, useful_life_months: 0,
      bas_asset_account: '1130', bas_accumulated_account: '1118', bas_expense_account: '7820',
      value_adjustments: [{ id: 'va-1', asset_id: 'as-plot', component_id: null, kind: 'impairment', adjustment_date: '2024-12-31', amount: 100_000, accumulated_account: '1118', journal_entry: { status: 'posted' } }],
    })
    const note = await buildingsNote(tables)
    expect(note.rows).toMatchObject({ 'cost.opening': 2_800_000, 'cost.inkop': 450_000, 'cost.forsaljningar': 300_000, 'impairment.opening': 100_000 })
    expect([note.carrying, note.balanceSheet]).toEqual([2_778_658, 2_778_658])
    expect(note.issues).toEqual([])
  })
})
