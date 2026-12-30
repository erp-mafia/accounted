/**
 * A year before the report's whose books cannot be read. The report is built
 * over the in-memory ledger and read back from both documents, the PDF and the
 * iXBRL file, which must say the same: a figure that is not known is left
 * empty in both, never printed as 0, and the report is held until it is read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { pdfTextStrings } from '@/tests/pdf-text'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { ArsredovisningK3PDF } from '../arsredovisning-k3-pdf'
import { ArsredovisningPDF } from '../arsredovisning-pdf'
import type { CanonicalAnnualReport } from '../compliance-types'
import { buildCanonicalAnnualReport } from '../model'

const unreadable = vi.hoisted(() => ({ periodId: null as string | null, filePeriodId: null as string | null }))
vi.mock('@/lib/reports/trial-balance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/reports/trial-balance')>()
  return {
    ...actual,
    generateTrialBalance: (...args: Parameters<typeof actual.generateTrialBalance>) =>
      args[2] === unreadable.periodId ? Promise.reject(new Error('read failed')) : actual.generateTrialBalance(...args),
  }
})
vi.mock('../balance-file-year', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../balance-file-year')>()),
  loadBalanceFileYears: async () =>
    new Map(unreadable.filePeriodId ? [[unreadable.filePeriodId, { kind: 'failed', filename: 'saldon.se' }]] : []),
}))

const RENDER_TIMEOUT = 60_000

/** `emptied`: a year whose figures are in an imported SIE balance file, with nothing booked in it. */
async function report(framework: 'k2' | 'k3', emptied?: string): Promise<CanonicalAnnualReport> {
  return reportOf(withoutBooks(reportBooks('aktiebolag'), emptied), framework)
}

async function reportOf(tables: ReturnType<typeof reportBooks>, framework: 'k2' | 'k3'): Promise<CanonicalAnnualReport> {
  const db = createLedgerFakeDb({
    companyId: BOOKS_COMPANY_ID,
    tables: { ...tables, companies: tables.companies.map((company) => ({ ...company, accounting_framework: framework })) },
  })
  return buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
    generatedAt: '2026-02-01T10:00:00.000Z',
    todayIso: '2026-02-01',
  })
}

function withoutBooks(tables: ReturnType<typeof reportBooks>, periodId?: string): ReturnType<typeof reportBooks> {
  const emptied = new Set(tables.journal_entries.filter((entry) => entry.fiscal_period_id === periodId).map((entry) => entry.id))
  return {
    ...tables,
    fiscal_periods: tables.fiscal_periods.map((year) =>
      year.id === periodId ? { ...year, closing_entry_id: null, closed_externally: true } : year,
    ),
    journal_entries: tables.journal_entries.filter((entry) => !emptied.has(entry.id)),
    journal_entry_lines: tables.journal_entry_lines.filter((line) => !emptied.has(line.journal_entry_id)),
  }
}

/** What holds the report because of its sources. */
const held = (model: CanonicalAnnualReport) =>
  model.validation.issues
    .filter((issue) => issue.code === 'AR-SOURCE-ERROR' && issue.severity === 'error')
    .map((issue) => issue.message)

/** The flerårsöversikt as the iXBRL document's reader sees it: a row per key figure, the headings first. */
function filedOverview(model: CanonicalAnnualReport): string[][] {
  if (!model.ixbrl) throw new Error('the model carries no iXBRL input')
  const { xhtml } = generateIxbrlDocument(model.ixbrl)
  const start = xhtml.indexOf('<th>Flerårsöversikt')
  return xhtml
    .slice(start, xhtml.indexOf('</table>', start))
    .split('</tr>')
    .map((row) => [...row.matchAll(/<t([hd])[^>]*>([\s\S]*?)<\/t\1>/g)].map(([, , cell]) => plain(cell.split(/<[^>]*>/).join(''))))
    .filter((cells) => cells.length > 0)
}

const plain = (text: string) => text.replace(/−/g, '-').replace(/\s/g, ' ')

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
  // The K3 iXBRL document is behind its release flags (ixbrl/k3-release.ts).
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  unreadable.periodId = null
  unreadable.filePeriodId = null
})

const UNREAD = [
  {
    year: '2024',
    periodId: 'fp-2024',
    saysFile: 'Den importerade SIE-filen för räkenskapsåret 2024 (saldon.se) kunde inte läsas, så årets jämförelsesiffror kan inte tas fram. Försök igen, och kontakta supporten om felet kvarstår.',
    says: 'Bokföringen för räkenskapsåret 2024 kunde inte hämtas, så jämförelsetalen saknas. ÅRL 3 kap. 5 § kräver föregående års belopp för varje post. Försök igen, och kontakta supporten om felet kvarstår.',
  },
  {
    year: '2023',
    periodId: 'fp-2023',
    saysFile: 'Beloppen för räkenskapsåret 2023 kunde inte hämtas ur den importerade SIE-filen (saldon.se), så flerårsöversikten kan inte visa dem. Försök igen, och kontakta supporten om felet kvarstår.',
    says: 'Beloppen för räkenskapsåret 2023 kunde inte hämtas, så flerårsöversikten kan inte visa dem. Försök igen, och kontakta supporten om felet kvarstår.',
  },
]
const CASES = UNREAD.flatMap(({ says, saysFile, ...unread }) =>
  (['k2', 'k3'] as const).flatMap((framework) => [
    { ...unread, framework, source: 'books', says },
    { ...unread, framework, source: 'SIE balance file', says: saysFile },
  ]),
)

describe('a year whose books cannot be read', () => {
  it.each(CASES)('$framework, $year, its $source: no figure in the PDF or the iXBRL document, and the report is held', async ({ framework, year, periodId, source, says }) => {
    const fromFile = source !== 'books'
    const emptied = fromFile ? periodId : undefined
    const read = await report(framework, emptied)
    if (fromFile) unreadable.filePeriodId = periodId
    else unreadable.periodId = periodId
    const model = await report(framework, emptied)

    const [headings, ...rows] = filedOverview(model)
    expect(headings.slice(1)).toEqual(['2025', '2024', '2023'])
    const column = headings.indexOf(year)
    expect(rows).toHaveLength(framework === 'k3' ? 4 : 3)
    expect(rows.map((row) => row[column])).toEqual(rows.map(() => ''))

    // The PDF prints a dash where the iXBRL document leaves the cell empty; the other years stand in both as before.
    const template = framework === 'k3' ? ArsredovisningK3PDF : ArsredovisningPDF
    const pdf = pdfTextStrings(await renderToBuffer(template({ data: model.report }))).map(plain).join('\n')
    filedOverview(read).slice(1).forEach(([label, ...cells], index) => {
      const printed = cells.map((cell, year) => (year + 1 === column ? '-' : cell))
      expect(pdf).toContain(label + printed.join(''))
      expect(rows[index]).toEqual([label, ...printed.map((cell) => (cell === '-' ? '' : cell))])
    })

    expect(held(read)).toEqual([])
    expect(held(model)).toEqual([says])
  }, RENDER_TIMEOUT)

  it.each(['books', 'SIE balance file'])('its opening is not known (%s): it is not called the first year, and a year stated before it stays', async (source) => {
    const tables = reportBooks('aktiebolag')
    tables.fiscal_periods = tables.fiscal_periods
      .filter((year) => year.id !== 'fp-2023')
      .map((year) => (year.id === 'fp-2024' ? { ...year, name: 'Första räkenskapsåret 2024', previous_period_id: null } : year))
    const stated = { period_start: '2023-01-01', net_revenue: 100_000, result_after_financial: 5_000, soliditet_pct: 40 }
    tables.arsredovisning_narratives[0].flerarsoversikt_years = { '2023-12-31': stated }
    if (source === 'books') unreadable.periodId = 'fp-2024'
    else unreadable.filePeriodId = 'fp-2024'

    const model = await reportOf(tables, 'k2')
    expect(model.overview_years?.missing[0]?.stated).toMatchObject(stated)
    expect(model.overview_years?.unplaced).toEqual([])
    expect(model.eligibility.size_classification).toBe('unknown')
  })

  it('what the year before it closed on is not known either, never 0 kr under the size limits', async () => {
    const tables = reportBooks('aktiebolag')
    tables.journal_entries = tables.journal_entries.filter(
      (entry) => entry.fiscal_period_id !== 'fp-2023' || entry.source_type === 'opening_balance',
    )
    tables.arsredovisning_narratives.push({ company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2023', medelantal_anstallda_override: 0 })
    unreadable.filePeriodId = 'fp-2024'

    expect((await reportOf(tables, 'k2')).eligibility.size_classification).toBe('unknown')
  })

  it('says of stated comparison figures that they cannot be printed', async () => {
    const tables = withoutBooks(reportBooks('aktiebolag'), 'fp-2024')
    tables.arsredovisning_narratives[0].comparison_figures = { Nettoomsattning: 900_000 }
    unreadable.filePeriodId = 'fp-2024'

    expect(held(await reportOf(tables, 'k2'))).toEqual([
      'Den importerade SIE-filen för räkenskapsåret 2024 (saldon.se) kunde inte läsas, så jämförelsetalen som angetts för det kan inte skrivas ut. Försök igen, och kontakta supporten om felet kvarstår.',
    ])
  })
})
