/**
 * A comparison year that holds only its ingående balans in Accounted, with no
 * SIE file to read its figures from, over the in-memory ledger. Nothing
 * happened in the year, or its bookkeeping is somewhere else: the books read
 * the same. The column shows the opening balances as the close and a result
 * of 0 kr, so the report says so, and what gives the year its own figures.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import type { CanonicalAnnualReport } from '../compliance-types'
import { flowStepForIssue } from '../flow/issues'
import { buildCanonicalAnnualReport } from '../model'

type Tables = Record<string, LedgerRow[]>

interface Company {
  framework?: 'k2' | 'k3'
  /** The comparison year is closed in Accounted. */
  closed?: boolean
  /** More columns of the narrative row of the year reported. */
  narrative?: LedgerRow
  /** The locked årsredovisning of the comparison year itself. */
  ownReport?: LedgerRow[]
}

function books({ framework = 'k2', closed = true, narrative = {}, ownReport = [] }: Company): Tables {
  const tables = reportBooks('aktiebolag')
  return {
    ...tables,
    companies: tables.companies.map((company) => ({ ...company, accounting_framework: framework })),
    fiscal_periods: tables.fiscal_periods.map((year) => (year.id === 'fp-2024' ? { ...year, is_closed: closed } : year)),
    arsredovisning_narratives: tables.arsredovisning_narratives.map((row) => ({ ...row, ...narrative })),
    annual_report_versions: ownReport,
  }
}

/** The same books with nothing but the ingående balans left in 2024. */
function openingOnly(company: Company): Tables {
  const tables = books(company)
  const gone = new Set(
    tables.journal_entries
      .filter((entry) => entry.fiscal_period_id === 'fp-2024' && entry.source_type !== 'opening_balance')
      .map((entry) => entry.id),
  )
  return {
    ...tables,
    fiscal_periods: tables.fiscal_periods.map((year) => (year.id === 'fp-2024' ? { ...year, closing_entry_id: null, closed_externally: year.is_closed } : year)),
    journal_entries: tables.journal_entries.filter((entry) => !gone.has(entry.id)),
    journal_entry_lines: tables.journal_entry_lines.filter((line) => !gone.has(line.journal_entry_id)),
  }
}

async function report(tables: Tables): Promise<CanonicalAnnualReport> {
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  return buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
    generatedAt: '2026-02-01T10:00:00.000Z',
    todayIso: '2026-02-01',
    includeIxbrl: false,
  })
}

/** What the report says of a comparison year without bookkeeping of its own. */
const said = (model: CanonicalAnnualReport) =>
  model.validation.issues.filter((issue) => issue.message.startsWith('Räkenskapsåret 2024 har bara ingående balanser'))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('a comparison year with only its opening balances in the books', () => {
  const REOPEN = '; ett klarmarkerat år öppnas igen under Inställningar > Bokföring och skatt > Räkenskapsår'
  it.each<{ year: string; company: Company; stated: string; reopen: string }>([
    { year: 'K2, closed', company: {}, stated: ', eller ange dess jämförelsetal,', reopen: REOPEN },
    { year: 'K2, open: its figures are not stated', company: { closed: false }, stated: '', reopen: '' },
    { year: 'K3, which takes no stated figures', company: { framework: 'k3' }, stated: '', reopen: REOPEN },
  ])('$year: says that the column is the opening balances and 0 kr', async ({ company, stated, reopen }) => {
    const model = await report(openingOnly(company))
    const { balansrakning, resultatrakning } = model.report
    expect(balansrakning.total_assets_previous).toBeGreaterThan(0)
    expect(resultatrakning.find((row) => row.semantic_key === 'income_statement_result')).toMatchObject({ previous: 0 })

    const issues = said(model)
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'AR-SOURCE-WARNING',
        severity: 'warning',
        message: `Räkenskapsåret 2024 har bara ingående balanser i Accounted, så dess belopp visar årets ingående balanser och ett resultat på 0 kr. ÅRL 3 kap. 5 § kräver föregående års belopp för varje post. Om företaget hade verksamhet det året: bokför året eller importera det med verifikationer${stated} innan årsredovisningen lämnas in${reopen}.`,
      }),
    ])
    // Beside the figures it is about, as what is said of a year read from an SIE file.
    expect(flowStepForIssue(issues[0])).toBe('income_statement')
  })

  it('says nothing when the column is the year\'s own figures', async () => {
    const own = [
      await report(books({})),
      // Stated in place of the books'.
      await report(openingOnly({ narrative: { comparison_figures: { Nettoomsattning: 20_000 } } })),
      // The year's own årsredovisning was locked on these books: a year in which nothing happened.
      await report(openingOnly({ ownReport: [{ company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2024', status: 'signed' }] })),
    ]
    expect(own.map(said)).toEqual([[], [], []])
  })
})
