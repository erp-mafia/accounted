/**
 * The years of the flerårsöversikt that are not in the books, typed in by
 * hand and followed the whole way: the fields of the form, the year's
 * narrative row (arsredovisning_narratives.flerarsoversikt_years), the
 * report, the iXBRL input, the iXBRL document and the PDF, over the in-memory
 * ledger. The PDF and the filed document are read back from one and the same
 * report and compared with each other, and every typed figure is held against
 * the taxonomy element, the unit and the dates it is filed under. A report
 * without a typed year is untouched: no new key, the same content hash. And
 * what the table cannot show is said: a year without figures, one that could
 * not be read, a typed one without its place.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { pdfTextStrings } from '@/tests/pdf-text'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { addMonthsIso } from '@/lib/dates/iso'
import type { TrialBalanceRow } from '@/types'
import { ArsredovisningK3PDF } from '../arsredovisning-k3-pdf'
import { ArsredovisningPDF } from '../arsredovisning-pdf'
import type { BalanceFileYearReading } from '../balance-file-year'
import type { CanonicalAnnualReport } from '../compliance-types'
import { buildCanonicalAnnualReport } from '../model'
import { mergeStatedOverviewYears, readOverviewYearDraft, type StatedOverviewYear, type StatedOverviewYears } from '../stated-overview-year'
import { annualReportContentHash } from '../version-service'

// One year's books can be made unreadable.
const unreadable = vi.hoisted(() => ({ periodId: null as string | null }))
vi.mock('@/lib/reports/trial-balance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/reports/trial-balance')>()
  return {
    ...actual,
    generateTrialBalance: (...args: Parameters<typeof actual.generateTrialBalance>) =>
      args[2] === unreadable.periodId ? Promise.reject(new Error('read failed')) : actual.generateTrialBalance(...args),
  }
})

// And its SIE balance file can be one that was read, one that was not used or one that failed.
const balanceFile = vi.hoisted(() => ({ of2023: null as BalanceFileYearReading | null }))
vi.mock('../balance-file-year', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../balance-file-year')>()
  return {
    ...actual,
    loadBalanceFileYears: async (...args: Parameters<typeof actual.loadBalanceFileYears>) =>
      balanceFile.of2023 ? new Map([['fp-2023', balanceFile.of2023]]) : actual.loadBalanceFileYears(...args),
  }
})

const RENDER_TIMEOUT = 60_000

/** What a person types for a year, and what it means in kronor and percent. */
interface TypedYear {
  dates: [start: string, end: string]
  typed: { net: string; result: string; total?: string; soliditet: string }
  filed: { net: number; result: number; total?: number; soliditet: number }
}

/** The narrative row's column once each year has been saved, one save at a time as the form sends them. */
const saved = (years: readonly StatedOverviewYear[]) =>
  years.reduce<StatedOverviewYears>((stored, { period_end, ...figures }) => mergeStatedOverviewYears(stored, { [period_end]: figures }), {})

/** The year as the form reads the fields, in the unit the table shows. */
function fromForm({ dates: [start, end], typed }: TypedYear, thousands: boolean): StatedOverviewYear {
  const reading = readOverviewYearDraft(
    {
      period_start: start,
      net_revenue: typed.net,
      result_after_financial: typed.result,
      balance_sheet_total: typed.total ?? '',
      soliditet_pct: typed.soliditet,
    },
    { periodEnd: end, stated: null, thousands, withBalanceSheetTotal: typed.total !== undefined },
  )
  if (!reading.year) throw new Error(`the form refuses ${start} to ${end}`)
  return reading.year
}

type Tables = Record<string, LedgerRow[]>

/** The books of a company that has moved here: nothing in Accounted from these years. */
function withoutYears(tables: Tables, ids: readonly string[]): Tables {
  const gone = new Set(tables.journal_entries.filter((entry) => ids.includes(String(entry.fiscal_period_id))).map((entry) => entry.id))
  return {
    ...withoutEntries(tables, gone),
    fiscal_periods: tables.fiscal_periods
      .filter((year) => !ids.includes(String(year.id)))
      .map((year) => (ids.includes(String(year.previous_period_id)) ? { ...year, previous_period_id: null } : year)),
  }
}

function withoutEntries(tables: Tables, gone: ReadonlySet<unknown>): Tables {
  return {
    ...tables,
    journal_entries: tables.journal_entries.filter((entry) => !gone.has(entry.id)),
    journal_entry_lines: tables.journal_entry_lines.filter((line) => !gone.has(line.journal_entry_id)),
  }
}

/** The same books for a company whose räkenskapsår run from July to June: every day half a year back. */
function withBrokenYears(tables: Tables): Tables {
  const back = (day: unknown) => addMonthsIso(String(day).slice(0, 10), -6) + String(day).slice(10)
  return {
    ...tables,
    fiscal_periods: tables.fiscal_periods.map((year) => ({
      ...year,
      name: `Räkenskapsår ${Number(year.name) - 1}/${year.name}`,
      period_start: back(year.period_start),
      period_end: back(year.period_end),
      locked_at: year.locked_at && back(year.locked_at),
    })),
    journal_entries: tables.journal_entries.map((entry) => ({
      ...entry,
      entry_date: back(entry.entry_date),
      created_at: back(entry.created_at),
    })),
    arsredovisning_narratives: tables.arsredovisning_narratives.map((row) => ({ ...row, agm_date: back(row.agm_date) })),
  }
}

interface Books {
  k3?: boolean
  tkr?: boolean
  brokenYears?: boolean
  /** The years that are not in Accounted, by period id. */
  without?: readonly string[]
  /** What the year's narrative row holds; undefined: the column is not there yet. */
  years?: readonly StatedOverviewYear[]
}

function books({ k3 = false, tkr = false, brokenYears = false, without = [], years }: Books): Tables {
  const moved = withoutYears(reportBooks('aktiebolag'), without)
  const tables = brokenYears ? withBrokenYears(moved) : moved
  return {
    ...tables,
    companies: tables.companies.map((company) => ({ ...company, accounting_framework: k3 ? 'k3' : 'k2' })),
    arsredovisning_narratives: tables.arsredovisning_narratives.map((row) => ({
      ...row,
      ...(tkr ? { flerarsoversikt_tkr: true } : {}),
      ...(years ? { flerarsoversikt_years: saved(years) } : {}),
    })),
  }
}

async function reportOver(tables: Tables): Promise<CanonicalAnnualReport> {
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  return buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
    generatedAt: '2026-02-01T10:00:00.000Z',
    todayIso: '2026-02-01',
  })
}

/** The oldest year in the books is 2021, with 2022 and 2023 not in Accounted: 2023's books, two years earlier. */
function with2021For2023(tables: Tables): Tables {
  const earlier = (day: unknown) => addMonthsIso(String(day).slice(0, 10), -24) + String(day).slice(10)
  return {
    ...tables,
    fiscal_periods: tables.fiscal_periods.map((year) =>
      year.id === 'fp-2023'
        ? { ...year, name: '2021', period_start: '2021-01-01', period_end: '2021-12-31', locked_at: earlier(year.locked_at) }
        : { ...year, previous_period_id: year.previous_period_id === 'fp-2023' ? null : year.previous_period_id },
    ),
    journal_entries: tables.journal_entries.map((entry) =>
      entry.fiscal_period_id === 'fp-2023'
        ? { ...entry, entry_date: earlier(entry.entry_date), created_at: earlier(entry.created_at) }
        : entry,
    ),
  }
}

/** 2023 is in Accounted, marked as closed in another system, and nothing is booked in it. */
function withEmpty2023(tables: Tables): Tables {
  const of2023 = new Set(tables.journal_entries.filter((entry) => entry.fiscal_period_id === 'fp-2023').map((entry) => entry.id))
  return {
    ...withoutEntries(tables, of2023),
    fiscal_periods: tables.fiscal_periods.map((year) =>
      year.id === 'fp-2023' ? { ...year, opening_balance_entry_id: null, closing_entry_id: null, closed_externally: true } : year,
    ),
  }
}

const report = (options: Books) => reportOver(books(options))
const overviewOf = (model: CanonicalAnnualReport) => model.report.forvaltningsberattelse.flerarsoversikt
const issueText = (model: CanonicalAnnualReport, code: string) =>
  model.validation.issues.filter((issue) => issue.code === code).map((issue) => issue.message).join('\n')
const issueCodes = (model: CanonicalAnnualReport) => model.validation.issues.map((issue) => issue.code)

/** As both documents print it: one minus sign, plain spaces. */
const plain = (text: string) => text.replace(/−/g, '-').replace(/\s/g, ' ')

interface FiledCell {
  /** What the reader sees. */
  text: string
  /** What the tag states: element, unit, the context's dates, and the value once scale and sign are read in. */
  fact: { element: string; unit: string; decimals: string; dates: string; value: number } | null
}

/** The flerårsöversikt of the iXBRL document, row by row, the headings first. */
function filedOverview(xhtml: string): FiledCell[][] {
  const dates = new Map(
    [...xhtml.matchAll(/<xbrli:context id="([^"]+)">[\s\S]*?<xbrli:period>([\s\S]*?)<\/xbrli:period>/g)].map(
      ([, id, period]) => [id, [...period.matchAll(/>(\d{4}-\d{2}-\d{2})</g)].map(([, day]) => day).join(' to ')] as const,
    ),
  )
  const start = xhtml.indexOf('<th>Flerårsöversikt')
  const table = xhtml.slice(start, xhtml.indexOf('</table>', start))
  return table.split('</tr>').flatMap((row) => {
    const cells = [...row.matchAll(/<t([hd])[^>]*>([\s\S]*?)<\/t\1>/g)].map(([, , cell]): FiledCell => {
      const tag = /<ix:nonFraction ([^>]*)>([^<]*)</.exec(cell)
      const attribute = (name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag?.[1] ?? '')?.[1] ?? ''
      return {
        text: plain(cell.split(/<[^>]*>/).join('')),
        fact: tag && {
          element: attribute('name'),
          unit: attribute('unitRef'),
          decimals: attribute('decimals'),
          dates: dates.get(attribute('contextRef')) ?? '',
          value: Number(`${attribute('sign')}${tag[2].replace(/\s/g, '').replace(',', '.')}e${attribute('scale')}`),
        },
      }
    })
    return cells.length > 0 ? [cells] : []
  })
}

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
  balanceFile.of2023 = null
})

const CASES: Array<Books & { name: string; typedYears: TypedYear[]; headings: string[] }> = [
  {
    name: 'K2 in kronor: one year typed in before three in the books',
    typedYears: [
      {
        dates: ['2022-01-01', '2022-12-31'],
        typed: { net: '1 234 567', result: '-48 210', soliditet: '41,5' },
        filed: { net: 1_234_567, result: -48_210, soliditet: 0.415 },
      },
    ],
    headings: ['2025', '2024', '2023', 'Räkenskapsår 2022'],
  },
  {
    name: 'K2 in tkr: a year of six months and one of eighteen',
    tkr: true,
    without: ['fp-2023'],
    typedYears: [
      {
        dates: ['2023-07-01', '2023-12-31'],
        typed: { net: '1 235', result: '-48', soliditet: '-12,4 %' },
        filed: { net: 1_235_000, result: -48_000, soliditet: -0.124 },
      },
      {
        dates: ['2022-01-01', '2023-06-30'],
        typed: { net: '0', result: '7', soliditet: '100' },
        filed: { net: 0, result: 7_000, soliditet: 1 },
      },
    ],
    headings: ['2025', '2024', 'Räkenskapsår 2023', 'Räkenskapsår 2022/2023'],
  },
  {
    name: 'K3 in kronor: years from July to June, the oldest the first of the company',
    k3: true,
    brokenYears: true,
    without: ['fp-2023'],
    typedYears: [
      {
        dates: ['2022-07-01', '2023-06-30'],
        typed: { net: '2 650 500', result: '310 400', total: '1 900 750', soliditet: '62' },
        filed: { net: 2_650_500, result: 310_400, total: 1_900_750, soliditet: 0.62 },
      },
      {
        dates: ['2021-11-16', '2022-06-30'],
        typed: { net: '400', result: '-9 300', total: '15 700', soliditet: '99,9' },
        filed: { net: 400, result: -9_300, total: 15_700, soliditet: 0.999 },
      },
    ],
    headings: [
      'Räkenskapsår 2024/2025',
      'Räkenskapsår 2023/2024',
      'Räkenskapsår 2022/2023',
      'Räkenskapsår 2021/2022',
    ],
  },
  {
    name: 'K3 in tkr: one year typed in before three in the books',
    k3: true,
    tkr: true,
    typedYears: [
      {
        dates: ['2022-01-01', '2022-12-31'],
        typed: { net: '48 210', result: '1 904', total: '31 077', soliditet: '33,3' },
        filed: { net: 48_210_000, result: 1_904_000, total: 31_077_000, soliditet: 0.333 },
      },
    ],
    headings: ['2025', '2024', '2023', 'Räkenskapsår 2022'],
  },
]

describe('a year typed in for the flerårsöversikt', () => {
  it.each(CASES)('$name: the same in the PDF and in the filed document', async ({ typedYears, headings, name: _name, ...options }) => {
    const tkr = options.tkr === true
    const years = typedYears.map((year) => fromForm(year, tkr))
    const [model, before] = await Promise.all([report({ ...options, years }), report({ ...options, years: [] })])
    if (!model.ixbrl) throw new Error('the model carries no iXBRL input')

    // The books' own years are as they were, and the typed ones say that they are typed.
    const rows = overviewOf(model)
    expect(rows.filter((row) => !row.stated)).toEqual(overviewOf(before))
    expect(rows.flatMap((row) => row.stated ?? []).reverse()).toEqual(
      typedYears.map(({ dates: [period_start, period_end] }) => ({ period_start, period_end })),
    )

    // The filed document: each typed figure under its element, its unit and the year's own dates.
    const { xhtml } = generateIxbrlDocument(model.ixbrl)
    const [heading, ...figures] = filedOverview(xhtml)
    expect(heading.map((cell) => cell.text)).toEqual([`Flerårsöversikt (${tkr ? 'tkr' : 'kr'})`, ...headings])
    typedYears.forEach(({ dates: [start, end], typed, filed }, index) => {
      const column = headings.length - typedYears.length + index + 1
      const cells = figures.map((row) => row[column])
      expect(cells.map((cell) => cell.text)).toEqual([
        typed.net,
        typed.result,
        ...(typed.total ? [typed.total] : []),
        filed.soliditet === 1 ? '100,0' : (filed.soliditet * 100).toFixed(1).replace('.', ','),
      ])
      const duration = `${start} to ${end}`
      const amount = (element: string, dates: string, value: number) => ({
        element: `se-gen-base:${element}`,
        unit: 'SEK',
        decimals: tkr && value !== 0 ? '-3' : '0',
        dates,
        value,
      })
      expect(cells.map((cell) => cell.fact)).toEqual([
        amount('Nettoomsattning', duration, filed.net),
        amount('ResultatEfterFinansiellaPoster', duration, filed.result),
        ...(filed.total === undefined ? [] : [amount('Tillgangar', end, filed.total)]),
        { element: 'se-gen-base:Soliditet', unit: 'procent', decimals: '3', dates: end, value: filed.soliditet },
      ])
    })

    // The PDF of the same report prints the same table: every heading and every row of figures.
    const template = options.k3 ? ArsredovisningK3PDF : ArsredovisningPDF
    const pdf = pdfTextStrings(await renderToBuffer(template({ data: model.report }))).map(plain).join('\n')
    const unspaced = (text: string) => text.replace(/\s/g, '')
    // A heading may be broken at its space.
    expect(unspaced(pdf)).toContain(unspaced(heading.map((cell) => cell.text).join('')))
    expect(figures).toHaveLength(options.k3 ? 4 : 3)
    for (const [label, ...cells] of figures) {
      expect(pdf).toContain(label.text + cells.map((cell) => cell.text).join(''))
    }

    // The check asks for the typed years to be reconciled and moves in nothing else, and what is typed is part of what is approved.
    const reconcile = model.validation.issues.find((issue) => issue.code === 'AR-OVERVIEW-STATED')
    expect(reconcile).toMatchObject({ severity: 'warning', section: 'management_report' })
    for (const year of headings.slice(-typedYears.length)) expect(reconcile?.message).toContain(year)
    expect(issueCodes(model).filter((code) => code !== 'AR-OVERVIEW-STATED')).toEqual(issueCodes(before))
    expect(annualReportContentHash(model)).not.toBe(annualReportContentHash(before))
  }, RENDER_TIMEOUT)

  const TYPED_2022: StatedOverviewYear = {
    period_start: '2022-01-01',
    period_end: '2022-12-31',
    net_revenue: 1_234_567,
    result_after_financial: -48_210,
    soliditet_pct: 41.5,
  }
  const TYPED_2023: StatedOverviewYear = { ...TYPED_2022, period_start: '2023-01-01', period_end: '2023-12-31' }

  it('changes nothing for a report without one, whether none is stated or the column is not there yet', async () => {
    const [column, empty] = await Promise.all([report({}), report({ years: [] })])
    expect(overviewOf(empty).some((row) => 'stated' in row)).toBe(false)
    expect(empty.report).toEqual(column.report)
    expect(empty.ixbrl).toEqual(column.ixbrl)
    expect(annualReportContentHash(empty)).toBe(annualReportContentHash(column))
  })

  it("never prints over a year in the books: the books' figures stand, and the typed ones are not asked about", async () => {
    const [model, before] = await Promise.all([report({ years: [TYPED_2023] }), report({})])
    expect(overviewOf(model)).toEqual(overviewOf(before))
    expect(model.validation.issues).toEqual(before.validation.issues)
    expect(annualReportContentHash(model)).toBe(annualReportContentHash(before))
    expect(model.overview_years?.missing).toEqual([expect.objectContaining({ period_end: '2022-12-31', stated: null })])
  })

  it('takes the figures of a räkenskapsår that is in Accounted without any, under its own name and dates', async () => {
    const model = await reportOver(withEmpty2023(books({ years: [TYPED_2023] })))
    expect(model.overview_years?.missing[0]).toMatchObject({ name: '2023', period_end: '2023-12-31', recorded: true })
    expect(overviewOf(model).find((row) => row.year === '2023')).toEqual({
      year: '2023',
      net_revenue: 1_234_567,
      result_after_financial: -48_210,
      soliditet_pct: 41.5,
      stated: { period_start: '2023-01-01', period_end: '2023-12-31' },
    })
  })

  it('says that a räkenskapsår without figures shows 0 kr, until its figures are typed in', async () => {
    const [empty, typed] = await Promise.all([
      reportOver(withEmpty2023(books({}))),
      reportOver(withEmpty2023(books({ years: [TYPED_2023] }))),
    ])
    expect(overviewOf(empty).find((row) => row.year === '2023')).toMatchObject({ net_revenue: 0, result_after_financial: 0 })
    expect(issueText(empty, 'AR-SOURCE-WARNING')).toContain(
      'Räkenskapsåret 2023 har inga bokförda händelser i Accounted, så flerårsöversikten visar 0 kr i nettoomsättning och resultat för det. Om företaget hade verksamhet det året: skriv in årets belopp under Flerårsöversikt, eller importera året om det inte går att skriva in där.',
    )
    expect(issueText(typed, 'AR-SOURCE-WARNING')).not.toContain('2023')
    expect(issueText(typed, 'AR-OVERVIEW-STATED')).toContain('Beloppen för 2023 i flerårsöversikten är inskrivna för hand.')
  })

  const row2023 = (account_number: string, amount: number): TrialBalanceRow => {
    const [debit, credit] = [Math.max(amount, 0), Math.max(-amount, 0)]
    return {
      account_number, account_name: account_number, account_class: Number(account_number[0]),
      opening_debit: 0, opening_credit: 0, period_debit: debit, period_credit: credit, closing_debit: debit, closing_credit: credit,
    }
  }
  const ROWS_2023 = [row2023('1930', 90_000), row2023('2081', -50_000), row2023('3001', -40_000)]
  const FILES_2023: Array<{ reading: BalanceFileYearReading; code: string; says: string }> = [
    {
      reading: { kind: 'read', filename: 'saldo.se', pair: { full: ROWS_2023, preClosing: ROWS_2023 }, results: { current: 40_000, previous: null } },
      code: 'AR-SOURCE-WARNING',
      says: 'Räkenskapsåret 2023 har bara ingående balanser i Accounted, så dess belopp i flerårsöversikten är hämtade ur den importerade SIE-filens utgående balanser och resultat (saldo.se).',
    },
    {
      reading: { kind: 'not_used', filename: 'saldo.se', reason: 'filen saknar utgående balanser (#UB) för året' },
      code: 'AR-SOURCE-WARNING',
      says: 'visar 0 kr i nettoomsättning och resultat för det. Den importerade SIE-filen (saldo.se) kan inte användas i stället: filen saknar utgående balanser (#UB) för året. Om',
    },
    {
      reading: { kind: 'failed', filename: 'saldo.se' },
      code: 'AR-SOURCE-ERROR',
      says: 'Beloppen för räkenskapsåret 2023 kunde inte hämtas ur den importerade SIE-filen (saldo.se), så flerårsöversikten kan inte visa dem.',
    },
  ]
  it.each(FILES_2023)("says once what became of an older year's SIE balance file: $reading.kind", async ({ reading, code, says }) => {
    balanceFile.of2023 = reading
    const model = await reportOver(withEmpty2023(books({})))
    const aboutFile = model.validation.issues.filter((issue) => issue.message.includes('saldo.se'))
    expect(aboutFile).toEqual([expect.objectContaining({ code, message: expect.stringContaining(says) })])
    if (reading.kind === 'read') expect(overviewOf(model).find((row) => row.year === '2023')).toMatchObject({ net_revenue: 40_000 })
  })

  it('says nothing of a räkenskapsår that the typed ones have pushed out of the table', async () => {
    const tables = with2021For2023(books({ years: [TYPED_2023, TYPED_2022] }))
    const models = [await reportOver(tables), await reportOver(withEmpty2023(tables))]
    for (const { reading } of FILES_2023) {
      balanceFile.of2023 = reading
      models.push(await reportOver(withEmpty2023(tables)))
    }
    balanceFile.of2023 = null
    unreadable.periodId = 'fp-2023'
    models.push(await reportOver(tables))
    for (const model of models) {
      expect(overviewOf(model).map((row) => row.year)).toEqual(['Räkenskapsår 2022', 'Räkenskapsår 2023', '2024', '2025'])
      expect(issueText(model, 'AR-SOURCE-WARNING') + issueText(model, 'AR-SOURCE-ERROR')).not.toMatch(/2021|saldo\.se/)
    }
  })

  it("says why a year's SIE file is not used, its own årsredovisning locked or not, and no longer when its typed figures print", async () => {
    // Two files are in place for 2023, so neither gives the year's figures (balance-file-year.ts).
    const twoFiles = (years: StatedOverviewYear[], ownReport: LedgerRow[] = []) => {
      const tables = withEmpty2023(books({ years }))
      const opening = { id: 'ib-2023', company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2023', entry_date: '2023-01-01', status: 'posted', source_type: 'opening_balance' }
      const line = (id: string, account_number: string, debit_amount: number, credit_amount: number) => ({
        id, company_id: BOOKS_COMPANY_ID, journal_entry_id: opening.id, account_number, debit_amount, credit_amount,
      })
      const file = { company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2023', filename: '2023.se', status: 'completed', job_state: null, mailed_file: false }
      return reportOver({
        ...tables,
        fiscal_periods: tables.fiscal_periods.map((year) => (year.id === 'fp-2023' ? { ...year, opening_balance_entry_id: opening.id } : year)),
        journal_entries: [...tables.journal_entries, opening],
        journal_entry_lines: [...tables.journal_entry_lines, line('ib-1', '1930', 25_000, 0), line('ib-2', '2081', 0, 25_000)],
        sie_imports: [{ ...file, id: 'sie-1' }, { ...file, id: 'sie-2' }],
        annual_report_versions: ownReport,
      })
    }
    const [empty, reported, typed] = await Promise.all([
      twoFiles([]),
      twoFiles([], [{ company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2023', status: 'signed' }]),
      twoFiles([TYPED_2023]),
    ])
    const aboutYear = (model: CanonicalAnnualReport) => issueText(model, 'AR-SOURCE-WARNING').split('\n').filter((text) => text.includes('2023'))
    for (const model of [empty, reported]) {
      expect(aboutYear(model)).toEqual([
        expect.stringContaining('visar 0 kr i nettoomsättning och resultat för det. Den importerade SIE-filen (2023.se, 2023.se) kan inte användas i stället: flera importer ligger kvar för året. Om'),
      ])
    }
    expect(aboutYear(typed)).toEqual([])
  })

  it('leaves out a typed year the years in Accounted no longer have room for, says so and lets it be taken away', async () => {
    const notShown = async (dates: { period_start: string; period_end: string }) => {
      const model = await report({ years: [{ ...TYPED_2022, ...dates }] })
      expect(overviewOf(model)).toHaveLength(3)
      expect(issueText(model, 'AR-SOURCE-WARNING')).toContain(
        `Flerårsöversikten visar inte det inskrivna året ${dates.period_start} till ${dates.period_end}`,
      )
      expect(model.overview_years?.unplaced).toEqual([expect.objectContaining(dates)])
    }
    await notShown({ period_start: '2021-07-01', period_end: '2022-06-30' })
    // Typed in for eighteen months: the books have got its last twelve since.
    await notShown({ period_start: '2022-07-01', period_end: '2023-12-31' })
  })

  it('holds the report while the books of an older year cannot be read, typed in or not: no figure is a guess', async () => {
    unreadable.periodId = 'fp-2023'
    for (const years of [[], [TYPED_2023]]) {
      const model = await report({ years })
      expect(overviewOf(model).some((row) => row.stated)).toBe(false)
      expect(model.validation.issues.filter((issue) => issue.code === 'AR-SOURCE-ERROR')).toEqual([
        expect.objectContaining({
          severity: 'error',
          message: expect.stringContaining('Beloppen för räkenskapsåret 2023 kunde inte hämtas, så flerårsöversikten kan inte visa dem.'),
        }),
      ])
    }
  })

  it('asks for the balansomslutning a K3 report shows when the year was typed in without it', async () => {
    const missing = 'Balansomslutningen saknas för Räkenskapsår 2022'
    const [k2, k3] = await Promise.all([report({ years: [TYPED_2022] }), report({ k3: true, years: [TYPED_2022] })])
    expect(issueText(k2, 'AR-SOURCE-WARNING')).not.toContain(missing)
    expect(issueText(k3, 'AR-SOURCE-WARNING')).toContain(missing)
  })

  it('asks for the year before the report first when it is the one that is missing', async () => {
    const moved = await report({ without: ['fp-2023', 'fp-2024'], years: [] })
    expect(moved.overview_years).toMatchObject({ previous_year_missing: true, missing: [] })
    // The statements print one year alone, as a first year's do: the check says so, and that the import mends it.
    expect(moved.report.previous_period).toBeNull()
    expect(moved.validation.issues.filter((issue) => issue.code === 'AR-COMPARATIVE-YEAR-MISSING')).toEqual([
      expect.objectContaining({
        severity: 'warning',
        section: 'statements',
        message: expect.stringContaining('visas utan jämförelsetal'),
        remediation: expect.stringContaining('SIE-fil'),
      }),
    ])
    expect(issueCodes(await report({ years: [] }))).not.toContain('AR-COMPARATIVE-YEAR-MISSING')
  })
})
