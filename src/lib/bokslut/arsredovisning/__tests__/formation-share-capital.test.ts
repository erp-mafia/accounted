/**
 * The share capital a company was formed with, in the first räkenskapsår's
 * Förändringar i eget kapital. BFN, "Hur redovisas inbetalt aktiekapital vid
 * bolagets bildande i specifikationen av förändringar i eget kapital?" (K2
 * and K3, page updated 2025-07-02): "Det inbetalda och registrerade
 * aktiekapitalet redovisas som Belopp vid årets ingång", as it is paid in
 * before the registration and so is in the öppningsbalansräkning (BFL 4 kap.
 * 3 §). The books here hold it as most do: a verifikat of the year, 1930
 * against 2081. The whole chain is the real one, from the ledger to the
 * document that is filed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { buildCanonicalAnnualReport } from '../model'
import { equitySpecificationTable } from '../equity-specification'

const OPTIONS = { generatedAt: '2027-02-01T10:00:00.000Z', todayIso: '2027-02-01' }

type Line = [account: string, debit: number, credit: number]
interface Verifikat {
  date: string
  lines: Line[]
  extra?: LedgerRow
}

const FORMATION: Verifikat = { date: '2026-08-24', lines: [['1930', 25_000, 0], ['2081', 0, 25_000]] }
const SALE: Verifikat = { date: '2026-11-02', lines: [['1930', 100_000, 0], ['3001', 0, 100_000]] }
const FEE: Verifikat = { date: '2026-08-25', lines: [['6570', 495, 0], ['1930', 0, 495]] }
const CLOSE: Verifikat = {
  date: '2026-12-31',
  lines: [['3001', 100_000, 0], ['6570', 0, 495], ['2099', 0, 99_505]],
  extra: { source_type: 'year_end' },
}

/** One year of books with no year before it, `start` the day it begins. */
function firstYearBooks(verifikat: Verifikat[], { start = '2026-08-24', name = 'Räkenskapsår 2026' } = {}): Record<string, LedgerRow[]> {
  const base = reportBooks('aktiebolag')
  const id = (index: number) => `je-${index + 1}`
  return {
    ...base,
    fiscal_periods: [
      {
        ...base.fiscal_periods[0],
        id: 'fp-2026',
        name,
        period_start: start,
        period_end: '2026-12-31',
        previous_period_id: null,
        opening_balance_entry_id: null,
        closing_entry_id: id(verifikat.length - 1),
        is_closed: false,
        locked_at: null,
      },
    ],
    journal_entries: verifikat.map(({ date, extra }, index) => ({
      id: id(index),
      company_id: BOOKS_COMPANY_ID,
      fiscal_period_id: 'fp-2026',
      entry_date: date,
      description: null,
      voucher_series: 'A',
      voucher_number: index + 1,
      status: 'posted',
      source_type: 'bank_transaction',
      reverses_id: null,
      correction_of_id: null,
      created_at: `${date}T12:00:00Z`,
      ...extra,
    })),
    journal_entry_lines: verifikat.flatMap(({ lines }, index) =>
      lines.map(([account, debit, credit], line) => ({
        id: `jl-${index + 1}-${line}`,
        journal_entry_id: id(index),
        company_id: BOOKS_COMPANY_ID,
        account_number: account,
        debit_amount: debit,
        credit_amount: credit,
        line_description: null,
        dimensions: {},
      })),
    ),
  }
}

/** The same books with 2027 after them: it opens on 2026's balances, sells for 10 000 and is closed. */
function withSecondYear(tables: Record<string, LedgerRow[]>): Record<string, LedgerRow[]> {
  const year: Array<[id: string, date: string, source: string, lines: Line[]]> = [
    ['je-ib', '2027-01-01', 'opening_balance', [['1930', 124_505, 0], ['2081', 0, 25_000], ['2098', 0, 99_505]]],
    ['je-sale', '2027-03-01', 'manual', [['1930', 10_000, 0], ['3001', 0, 10_000]]],
    ['je-close', '2027-12-31', 'year_end', [['3001', 10_000, 0], ['2099', 0, 10_000]]],
  ]
  return {
    ...tables,
    fiscal_periods: [
      { ...tables.fiscal_periods[0], is_closed: true },
      {
        ...tables.fiscal_periods[0],
        id: 'fp-2027',
        name: 'Räkenskapsår 2027',
        period_start: '2027-01-01',
        period_end: '2027-12-31',
        previous_period_id: 'fp-2026',
        opening_balance_entry_id: 'je-ib',
        closing_entry_id: 'je-close',
      },
    ],
    journal_entries: [
      ...tables.journal_entries,
      ...year.map(([id, date, source], index) => ({
        ...tables.journal_entries[0],
        id,
        fiscal_period_id: 'fp-2027',
        entry_date: date,
        voucher_number: index + 1,
        source_type: source,
      })),
    ],
    journal_entry_lines: [
      ...tables.journal_entry_lines,
      ...year.flatMap(([id, , , lines]) =>
        lines.map(([account, debit, credit], line) => ({
          ...tables.journal_entry_lines[0],
          id: `jl-${id}-${line}`,
          journal_entry_id: id,
          account_number: account,
          debit_amount: debit,
          credit_amount: credit,
        })),
      ),
    ],
  }
}

async function build(tables: Record<string, LedgerRow[]>, framework: 'k2' | 'k3' = 'k2', fiscalPeriodId = 'fp-2026') {
  const db = createLedgerFakeDb({
    companyId: BOOKS_COMPANY_ID,
    tables: { ...tables, companies: tables.companies.map((row) => ({ ...row, accounting_framework: framework })) },
  })
  return buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, fiscalPeriodId, { ...OPTIONS, stage: 'draft' })
}

type Model = Awaited<ReturnType<typeof build>>

/** The table of the PDF and the page: each row's label, its Aktiekapital cell and its total. */
function reportRows(model: Model) {
  const spec = model.report.equity_specification!
  const table = equitySpecificationTable(spec.current, spec.row_labels)
  const column = table.columns.findIndex((c) => c.concept === 'Aktiekapital')
  return table.rows.map((row) => [row.label, row.cells[column], row.total])
}

/** The table of the document that is filed. */
function filedTable(model: Model) {
  const { xhtml } = generateIxbrlDocument(model.ixbrl!)
  const start = xhtml.indexOf('<th>Förändringar i eget kapital</th>')
  expect(start).toBeGreaterThan(0)
  const table = xhtml.slice(start, xhtml.indexOf('</table>', start))
  const labels = [...table.matchAll(/<tr[^>]*><th>([^<]*)<\/th>/g)].map((match) => match[1])
  const facts = (name: string) =>
    [...table.matchAll(new RegExp(`<ix:nonFraction contextRef="([^"]+)" name="se-gen-base:${name}"[^>]*>([^<]*)<`, 'g'))].map((match) => [
      match[1],
      Number(match[2].replace(/\s/g, '')),
    ])
  const instant = (context: string) =>
    new RegExp(`<xbrli:context id="${context}">[\\s\\S]*?<xbrli:instant>([^<]+)<`).exec(xhtml)?.[1]
  return { labels, facts, instant }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-02-01T10:00:00Z'))
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('the aktiekapital of a company formed this year', () => {
  it.each([
    ['k2', 'Belopp vid årets ingång', 'Belopp vid årets utgång'],
    ['k3', 'Ingående balans', 'Utgående balans'],
  ] as const)('%s: is what the year opens on, not a nyemission, in the report and in the filed document', async (framework, opening, closing) => {
    const model = await build(firstYearBooks([FORMATION, FEE, SALE, CLOSE]), framework)
    expect(model.report.accounting_framework).toBe(framework)
    expect(reportRows(model)).toEqual([
      [opening, 25_000, 25_000],
      ['Årets resultat', 0, 99_505],
      [closing, 25_000, 124_505],
    ])
    expect(model.report.equity_specification!.warnings).toEqual([])
    expect(model.validation.issues.map((issue) => issue.code)).not.toContain('AR-EQUITY-SPECIFICATION-MISMATCH')

    const filed = filedTable(model)
    expect(filed.labels).toEqual([opening, 'Årets resultat', closing])
    expect(filed.facts('Aktiekapital')).toEqual([['balans1', 25_000], ['balans0', 25_000]])
    expect(filed.facts('EgetKapital')).toEqual([['balans1', 25_000], ['balans0', 124_505]])
    // The balance date before the year: the day before it starts.
    expect(filed.instant('balans1')).toBe('2026-08-23')
  })

  it('leaves the books alone: the balance sheet is the one it was', async () => {
    const model = await build(firstYearBooks([FORMATION, FEE, SALE, CLOSE]))
    expect(model.report.balansrakning.total_assets).toBe(124_505)
    expect(model.report.balansrakning.total_equity_liabilities).toBe(124_505)
  })

  it('shows a nyemission later in the first year as one, beside the formation', async () => {
    const issue: Verifikat = { date: '2026-10-15', lines: [['1930', 75_000, 0], ['2081', 0, 75_000]] }
    const model = await build(firstYearBooks([FORMATION, FEE, issue, SALE, CLOSE]))
    expect(reportRows(model)).toEqual([
      ['Belopp vid årets ingång', 25_000, 25_000],
      ['Nyemission', 75_000, 75_000],
      ['Årets resultat', 0, 99_505],
      ['Belopp vid årets utgång', 100_000, 199_505],
    ])
  })

  it('counts a year that starts on the first of a month as the first only when the company says it is', async () => {
    const start = { start: '2026-08-01' }
    const books = [{ ...FORMATION, date: '2026-08-01' }, FEE, SALE, CLOSE]
    const unknown = await build(firstYearBooks(books, start))
    expect(reportRows(unknown).map(([label]) => label)).toContain('Nyemission')
    const declared = await build(firstYearBooks(books, { ...start, name: 'Första räkenskapsåret 2026' }))
    expect(reportRows(declared)[0]).toEqual(['Belopp vid årets ingång', 25_000, 25_000])
    expect(reportRows(declared).map(([label]) => label)).not.toContain('Nyemission')
  })

  it('opens the comparison year on it where K3 prints that year, and leaves what a K2 report stores of it as it was', async () => {
    const books = withSecondYear(firstYearBooks([FORMATION, FEE, SALE, CLOSE]))
    const comparison = async (framework: 'k2' | 'k3') => {
      const { equity_specification: spec } = (await build(books, framework, 'fp-2027')).report
      expect(spec!.current.posts.find((post) => post.concept === 'Aktiekapital')).toMatchObject({ opening: 25_000, movements: {}, closing: 25_000 })
      return spec!.previous!.posts.find((post) => post.concept === 'Aktiekapital')
    }
    expect(await comparison('k3')).toMatchObject({ opening: 25_000, movements: {}, closing: 25_000 })
    expect(await comparison('k2')).toMatchObject({ opening: 0, movements: { nyemission: 25_000 }, closing: 25_000 })
  })
})
