/**
 * The comparison column stated post by post (comparison-figures.ts), over
 * three years of books in the in-memory ledger: 2025 is reported, 2024 is
 * the comparison year.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { buildCanonicalAnnualReport } from '../model'
import type { CanonicalAnnualReport } from '../compliance-types'
import { annualReportContentHash } from '../version-service'

// The comparison year's books can be made unreadable (unreadableYear).
const unreadable = vi.hoisted(() => ({ periodId: null as string | null }))
vi.mock('@/lib/reports/trial-balance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/reports/trial-balance')>()
  return {
    ...actual,
    generateTrialBalance: (...args: Parameters<typeof actual.generateTrialBalance>) => {
      if (args[2] === unreadable.periodId) return Promise.reject(new Error('read failed'))
      return actual.generateTrialBalance(...args)
    },
  }
})

const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01' }

function ledger(figures?: Record<string, number>, options: { comparisonYearOpen?: boolean } = {}) {
  const tables = reportBooks('aktiebolag')
  if (figures) {
    tables.arsredovisning_narratives = tables.arsredovisning_narratives.map((row) => ({ ...row, comparison_figures: figures }))
  }
  if (options.comparisonYearOpen) {
    tables.fiscal_periods = tables.fiscal_periods.map((row) =>
      row.id === 'fp-2024' ? { ...row, is_closed: false, locked_at: null } : row,
    )
  }
  return createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
}

async function build(figures?: Record<string, number>, options: { comparisonYearOpen?: boolean } = {}) {
  const db = ledger(figures, options)
  return buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', OPTIONS)
}

function post(model: CanonicalAnnualReport, concept: string) {
  const found = model.comparison_figures?.posts.find((p) => p.concept === concept)
  if (!found) throw new Error(`no post ${concept}`)
  return found
}

function incomeRow(model: CanonicalAnnualReport, key: string) {
  return model.report.resultatrakning.find((row) => row.semantic_key === key)
}

function issueCodes(model: CanonicalAnnualReport, severity?: 'error' | 'warning') {
  return model.validation.issues.filter((issue) => !severity || issue.severity === severity).map((issue) => issue.code)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
  unreadable.periodId = null
})

describe('stated comparison figures', () => {
  it("offers every post with the books' figure while nothing is stated, and changes nothing", async () => {
    const model = await build()
    expect(model.comparison_figures).toMatchObject({ year: '2024', refused: null })
    expect(post(model, 'Nettoomsattning')).toMatchObject({ books: 20_000, stated: null })
    expect(model.report.disclosures.comparison_figures).toBeUndefined()
    expect(issueCodes(model)).not.toContain('AR-COMPARISON-STATED')
  })

  it('prints a balanced stated column, recomputes its sums and asks for it to be reconciled', async () => {
    const books = await build()
    const bank = post(books, 'KassaBankExklRedovisningsmedel').books
    const result = post(books, 'AretsResultatEgetKapital').books
    const model = await build({
      Nettoomsattning: 21_000,
      AretsResultatEgetKapital: result + 1_000,
      KassaBankExklRedovisningsmedel: bank + 1_000,
    })

    expect(post(model, 'Nettoomsattning')).toMatchObject({ books: 20_000, stated: 21_000 })
    expect(model.report.disclosures.comparison_figures).toEqual({
      Nettoomsattning: 21_000,
      AretsResultatEgetKapital: result + 1_000,
      KassaBankExklRedovisningsmedel: bank + 1_000,
    })
    expect(model.report.resultatrakning.find((row) => row.label === 'Nettoomsättning')?.previous).toBe(21_000)
    expect(incomeRow(model, 'income_statement_result')?.previous).toBe((incomeRow(books, 'income_statement_result')?.previous ?? 0) + 1_000)
    expect(model.report.balansrakning.total_assets_previous).toBe((books.report.balansrakning.total_assets_previous ?? 0) + 1_000)
    expect(model.report.balansrakning.total_equity_liabilities_previous).toBe(model.report.balansrakning.total_assets_previous)
    // This year is the books' as before.
    expect(model.report.balansrakning.total_assets).toBe(books.report.balansrakning.total_assets)
    expect(incomeRow(model, 'income_statement_result')?.current).toBe(incomeRow(books, 'income_statement_result')?.current)

    expect(issueCodes(model, 'warning')).toContain('AR-COMPARISON-STATED')
    expect(issueCodes(model)).not.toContain('AR-COMPARISON-UNBALANCED')
    expect(issueCodes(model)).not.toContain('AR-COMPARISON-RESULT-MISMATCH')
    expect(model.validation.issues.find((issue) => issue.code === 'AR-COMPARISON-STATED')?.message).toContain('fastställda årsredovisningen för 2024')
  })

  it('blocks a stated column whose balance sheet does not balance or whose result differs between the statements', async () => {
    const model = await build({ Nettoomsattning: 21_000 })
    expect(issueCodes(model, 'error')).toContain('AR-COMPARISON-RESULT-MISMATCH')
    expect(issueCodes(model)).not.toContain('AR-COMPARISON-UNBALANCED')

    const unbalanced = await build({ KassaBankExklRedovisningsmedel: 1 })
    expect(issueCodes(unbalanced, 'error')).toContain('AR-COMPARISON-UNBALANCED')
  })

  it("leaves another report's content unchanged: the hash moves only when a figure is stated", async () => {
    const books = await build()
    const same = await build({})
    expect(annualReportContentHash(same)).toBe(annualReportContentHash(books))
    const stated = await build({ Nettoomsattning: 21_000 })
    expect(annualReportContentHash(stated)).not.toBe(annualReportContentHash(books))
  })

  it('opens the equity specification on the stated column and prints its figures in the flerårsöversikt', async () => {
    const books = await build()
    const result = post(books, 'AretsResultatEgetKapital').books
    const bank = post(books, 'KassaBankExklRedovisningsmedel').books
    const model = await build({
      Nettoomsattning: 21_000,
      AretsResultatEgetKapital: result + 1_000,
      KassaBankExklRedovisningsmedel: bank + 1_000,
    })

    // The year opens on the stated column. Last year's result is still the
    // stämma's disposition, and the 1 000 kr the books' opening equity falls
    // short of the adopted report is the correction of an earlier year's
    // error (K2 punkt 2.12), on its own row: nothing is left over.
    const spec = model.report.equity_specification
    expect(spec?.previous).toBeNull()
    const row = (concept: string) => spec?.current.posts.find((p) => p.concept === concept)
    expect(row('AretsResultatEgetKapital')).toMatchObject({
      opening: result + 1_000,
      movements: { resultatdisposition: -(result + 1_000), arets_resultat: expect.any(Number) },
    })
    expect(row('BalanseratResultat')?.movements).toEqual({ resultatdisposition: result + 1_000, rattelse_av_fel: -1_000 })
    expect(spec?.kinds).toContain('rattelse_av_fel')
    expect(spec?.warnings).toEqual([])

    const years = model.report.forvaltningsberattelse.flerarsoversikt
    const before = books.report.forvaltningsberattelse.flerarsoversikt
    const previous = years.find((row) => row.year.includes('2024'))
    expect(previous?.net_revenue).toBe(21_000)
    expect(previous?.soliditet_pct).not.toBe(before.find((row) => row.year.includes('2024'))?.soliditet_pct)
    // This year and the years before the comparison year are the books'.
    expect(years.filter((row) => !row.year.includes('2024'))).toEqual(before.filter((row) => !row.year.includes('2024')))
  })

  it("blocks the report when the comparison year's books cannot be read and figures are stated", async () => {
    unreadable.periodId = 'fp-2024'
    const stated = await build({ Nettoomsattning: 21_000 })
    expect(stated.report.previous_period).toBeNull()
    expect(stated.validation.issues.find((issue) => issue.code === 'AR-SOURCE-ERROR')?.message).toContain(
      'jämförelsetalen som angetts för det kan inte skrivas ut',
    )

    // Nothing stated: the column is left out with a warning, as before.
    const books = await build()
    expect(issueCodes(books, 'error')).not.toContain('AR-SOURCE-ERROR')
    expect(books.validation.issues.some((issue) => issue.message.includes('Jämförelsesiffror kunde inte hämtas'))).toBe(true)
  })

  it('refuses new figures while the comparison year is open, and still prints what is stated', async () => {
    const model = await build({ Nettoomsattning: 21_000 }, { comparisonYearOpen: true })
    expect(model.comparison_figures?.refused).toBe('comparison_year_open')
    expect(post(model, 'Nettoomsattning').stated).toBe(21_000)
    expect(model.report.resultatrakning.find((row) => row.label === 'Nettoomsättning')?.previous).toBe(21_000)
    expect(model.validation.issues.some((issue) => issue.message.includes('2024 är inte längre avslutat'))).toBe(true)
  })
})
