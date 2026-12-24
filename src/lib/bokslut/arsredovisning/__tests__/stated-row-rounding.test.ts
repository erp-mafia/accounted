/**
 * The rows a user states in the note on anläggningstillgångar are in whole
 * kronor, the books in öre. An uppskrivning (ÅRL 4 kap. 6 §) is in the note
 * only by such rows, one for every year it is written off, and each year
 * opens on last year's utgående balans (ÅRL 2 kap. 4 § första stycket 7).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, bookInReportBooks, reportBooks } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { buildCanonicalAnnualReport } from '../model'

const NBSP = String.fromCharCode(160)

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

/**
 * An office building for 1 000 000 kr, 20 000 kr a year since 2023, written
 * up by 100 000,50 kr on 31 December 2023 and that written off over 30 years:
 * 3 333,35 kr a year. Every row states what is booked, in whole kronor.
 */
async function report(avskrivning2025: number) {
  const tables = reportBooks('aktiebolag')
  tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: 'k3' }))
  const book = (date: string, description: string, lines: Array<[string, number, number]>) => bookInReportBooks(tables, { date, description, lines })
  book('2023-01-01', 'Köp av kontorshus', [['1110', 1_000_000, 0], ['2350', 0, 1_000_000]])
  for (const year of ['2023', '2024', '2025']) book(`${year}-12-31`, 'Avskrivning byggnad', [['7821', 20_000, 0], ['1119', 0, 20_000]])
  book('2023-12-31', 'Uppskrivning av kontorshus', [['1110', 100_000.5, 0], ['2085', 0, 100_000.5]])
  for (const year of ['2024', '2025']) book(`${year}-12-31`, 'Avskrivning på uppskrivet belopp', [['7821', 3_333.35, 0], ['1119', 0, 3_333.35]])

  const asset = (row: LedgerRow): LedgerRow => ({
    company_id: BOOKS_COMPANY_ID, user_id: 'user-1', acquisition_type: 'purchase', salvage_value: 0, depreciation_method: 'linear', disposed_at: null,
    disposed_proceeds: null, components: [], k3_components: null, value_adjustments: [], opening_accumulated_depreciation: 0,
    opening_depreciation_date: null, depreciation_start_date: null, created_at: '2023-01-01T12:00:00Z', ...row,
  })
  tables.assets = [
    asset({ id: 'as-computer', name: 'Dator', category: 'computer', acquisition_date: '2023-06-01', acquisition_cost: 5_000, useful_life_months: 60, bas_asset_account: '1220', bas_accumulated_account: '1229', bas_expense_account: '7832' }),
    asset({ id: 'as-house', name: 'Kontorshus', category: 'building', acquisition_date: '2023-01-01', acquisition_cost: 1_000_000, useful_life_months: 600, bas_asset_account: '1110', bas_accumulated_account: '1119', bas_expense_account: '7821' }),
  ]
  tables.depreciation_schedules = ['2023', '2024', '2025'].flatMap((year): LedgerRow[] =>
    [['as-computer', 1_000], ['as-house', 20_000]].map(([id, amount]) => ({
      id: `ds-${id}-${year}`, asset_id: id, company_id: BOOKS_COMPANY_ID, fiscal_period_id: `fp-${year}`, planned_depreciation: amount, journal_entry_id: `je-${id}-${year}`,
    })),
  )
  const stated: Record<string, Record<string, number>> = {
    'fp-2023': { 'revaluation.arets': 100_001 },
    'fp-2024': { 'revaluation.avskrivningar': 3_333 },
    'fp-2025': { 'revaluation.avskrivningar': avskrivning2025 },
  }
  tables.arsredovisning_narratives = Object.entries(stated).map(([fiscal_period_id, rows]) => ({
    company_id: BOOKS_COMPANY_ID, fiscal_period_id, agm_date: '2026-04-15', fixed_asset_note_rows: { ByggnaderMark: rows },
  }))
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
    generatedAt: '2026-02-01T10:00:00.000Z',
    todayIso: '2026-02-01',
  })
  const note = model.report.noter.find((entry) => entry.title === 'Anläggningstillgångar')!
  return {
    model,
    refused: (model.report.errors ?? []).filter((error) => /nläggningsnot/.test(error)).map((error) => error.split(NBSP).join(' ')),
    body: note.body.split(NBSP).join(' '),
    carrying: note.fixedAssets!.find((table) => table.post === 'ByggnaderMark')!.carrying,
  }
}

describe('a K3 note whose uppskrivning is stated in whole kronor', () => {
  it('ties to the books when every year states what it booked', async () => {
    const { model, refused, body, carrying } = await report(3_333)
    expect(refused).toEqual([])
    // 100 000,50 - 3 333,35 in the books, where the rows alone left 96 668.
    expect(body).toContain('Ingående uppskrivningar: 96 667 kr')
    expect(body).toContain('Årets avskrivningar på uppskrivet belopp: −3 333 kr')
    expect(body).toContain('Utgående uppskrivningar: 93 334 kr')
    // 1 000 000 - 60 000 + 93 333,80: the balance sheet's figure.
    expect(carrying).toBe(1_033_334)
    expect(generateIxbrlDocument(model.ixbrl!).warnings.filter((warning) => /nläggningsnot/.test(warning))).toEqual([])
  })

  it('is still refused when a row is not what was booked', async () => {
    const { refused } = await report(3_330)
    expect(refused).toEqual([expect.stringContaining('Anläggningsnoten för Byggnader och mark: redovisat värde (1 033 337 kr) stämmer inte')])
  })
})
