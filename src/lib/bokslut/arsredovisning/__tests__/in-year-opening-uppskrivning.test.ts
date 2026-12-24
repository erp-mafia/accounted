/**
 * A building written up before the company came to Accounted, whose "redan
 * avskrivet per datum" is dated inside the year reported. The note opens on
 * last year's utgående balans (ÅRL 2 kap. 4 § första stycket 7) and shows the
 * year's avskrivningar and what was done to the uppskrivningar (5 kap. 8 §
 * första stycket 4 and 6), and it ties to the balance sheet.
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

describe('a K3 note on a building with an uppskrivning and an opening amount dated inside the year', () => {
  it('opens as the books do and ties to the balance sheet', async () => {
    const tables = reportBooks('aktiebolag')
    tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: 'k3' }))
    const book = (date: string, description: string, lines: Array<[string, number, number]>) => bookInReportBooks(tables, { date, description, lines })
    // 3 000 000 kr over 50 years, written up by 500 000 kr in 2023 and that written off by 15 000 kr a year.
    book('2023-01-01', 'Köp av lagerlokal', [['1110', 3_000_000, 0], ['2350', 0, 3_000_000]])
    book('2023-12-31', 'Avskrivning byggnad', [['7821', 60_000, 0], ['1119', 0, 60_000]])
    book('2023-12-31', 'Uppskrivning av lagerlokal', [['1110', 500_000, 0], ['2085', 0, 500_000]])
    book('2024-12-31', 'Avskrivning byggnad', [['7821', 75_000, 0], ['1119', 0, 75_000]])
    // The previous system's half year, then the register's plan.
    book('2025-06-30', 'Avskrivning byggnad januari till juni', [['7821', 30_000, 0], ['1119', 0, 30_000]])
    book('2025-12-31', 'Avskrivning byggnad juli till december', [['7821', 30_246.58, 0], ['1119', 0, 30_246.58]])
    book('2025-12-31', 'Avskrivning på uppskrivet belopp', [['7821', 15_000, 0], ['1119', 0, 15_000]])

    const asset = (row: LedgerRow): LedgerRow => ({
      company_id: BOOKS_COMPANY_ID, user_id: 'user-1', acquisition_type: 'purchase', salvage_value: 0, depreciation_method: 'linear', disposed_at: null,
      disposed_proceeds: null, components: [], k3_components: null, value_adjustments: [], opening_accumulated_depreciation: 0,
      opening_depreciation_date: null, depreciation_start_date: null, created_at: '2025-07-01T12:00:00Z', ...row,
    })
    tables.assets = [
      asset({ id: 'as-computer', name: 'Dator', category: 'computer', acquisition_date: '2023-06-01', acquisition_cost: 5_000, useful_life_months: 60, bas_asset_account: '1220', bas_accumulated_account: '1229', bas_expense_account: '7832' }),
      asset({ id: 'as-house', name: 'Lagerlokal', category: 'building', acquisition_date: '2023-01-01', acquisition_cost: 3_000_000, useful_life_months: 600, bas_asset_account: '1110', bas_accumulated_account: '1119', bas_expense_account: '7821', opening_accumulated_depreciation: 150_000, opening_depreciation_date: '2025-06-30' }),
    ]
    const posted: Array<[string, string, number]> = [['as-computer', '2023', 1_000], ['as-computer', '2024', 1_000], ['as-computer', '2025', 1_000], ['as-house', '2025', 30_246.58]]
    tables.depreciation_schedules = posted.map(([id, year, amount]): LedgerRow => ({
      id: `ds-${id}-${year}`, asset_id: id, company_id: BOOKS_COMPANY_ID, fiscal_period_id: `fp-${year}`, planned_depreciation: amount, journal_entry_id: `je-${id}-${year}`,
    }))
    tables.arsredovisning_narratives = [{
      company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2025', agm_date: '2026-04-15',
      fixed_asset_note_rows: { ByggnaderMark: { 'revaluation.ingaende': 485_000, 'revaluation.avskrivningar': 15_000 } },
    }]
    const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
    const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
      generatedAt: '2026-02-01T10:00:00.000Z',
      todayIso: '2026-02-01',
    })

    expect((model.report.errors ?? []).filter((error) => /nläggningsnot/.test(error))).toEqual([])
    const note = model.report.noter.find((entry) => entry.title === 'Anläggningstillgångar')!
    const body = note.body.split(NBSP).join(' ')
    expect(body).toContain('Ingående avskrivningar: −120 000 kr')
    expect(body).toContain('Årets avskrivningar: −60 247 kr')
    expect(body).toContain('Ingående uppskrivningar: 485 000 kr')
    expect(body).toContain('Årets avskrivningar på uppskrivet belopp: −15 000 kr')
    // 3 500 000 - 60 000 - 75 000 - 75 246,58.
    expect(note.fixedAssets!.find((table) => table.post === 'ByggnaderMark')!.carrying).toBe(3_289_753)
    expect([...model.report.warnings, ...generateIxbrlDocument(model.ixbrl!).warnings].filter((warning) => /nläggningsnot/.test(warning))).toEqual([])
  })
})
