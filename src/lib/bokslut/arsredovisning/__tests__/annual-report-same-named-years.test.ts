/**
 * Years that share a name. Two räkenskapsår within one calendar year get the
 * same one (fiscalYearName), and a name can be edited. The flerårsöversikt of
 * the iXBRL document states every year under that year's own dates, whatever
 * the years are called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import type { CanonicalAnnualReport } from '../compliance-types'
import { buildCanonicalAnnualReport } from '../model'

/** The report for 2025 in books that run from 2022 to 2026, nothing booked in the first year or the last, with these names, newest first. */
async function report(names: readonly string[]): Promise<CanonicalAnnualReport> {
  const tables = reportBooks('aktiebolag')
  const unbooked = (year: number): LedgerRow => ({
    id: `fp-${year}`,
    company_id: BOOKS_COMPANY_ID,
    period_start: `${year}-01-01`,
    period_end: `${year}-12-31`,
    previous_period_id: null,
    opening_balance_entry_id: null,
    closing_entry_id: null,
    is_closed: false,
    closed_externally: false,
    locked_at: null,
  })
  const oldestFirst = [...names].reverse()
  const years = [unbooked(2022), ...tables.fiscal_periods, unbooked(2026)].map((year, index) => ({ ...year, name: oldestFirst[index] }))
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables: { ...tables, fiscal_periods: years } })
  return buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
    generatedAt: '2026-02-01T10:00:00.000Z',
    todayIso: '2026-02-01',
  })
}

/** The nettoomsättning of the filed flerårsöversikt, newest first: what each column states, and for which dates. */
function filedRevenue(model: CanonicalAnnualReport): Array<{ dates: string; kronor: string }> {
  if (!model.ixbrl) throw new Error('the model carries no iXBRL input')
  const { xhtml } = generateIxbrlDocument(model.ixbrl)
  const dates = new Map(
    [...xhtml.matchAll(/<xbrli:context id="([^"]+)">[\s\S]*?<xbrli:period>([\s\S]*?)<\/xbrli:period>/g)].map(
      ([, id, period]) => [id, [...period.matchAll(/>(\d{4}-\d{2}-\d{2})</g)].map(([, day]) => day).join(' to ')] as const,
    ),
  )
  const start = xhtml.indexOf('<th>Flerårsöversikt')
  const table = start === -1 ? '' : xhtml.slice(start, xhtml.indexOf('</table>', start))
  return [...table.matchAll(/<ix:nonFraction ([^>]*name="[^"]*:Nettoomsattning"[^>]*)>([^<]*)</g)].map(([, attributes, text]) => ({
    dates: dates.get(/contextRef="([^"]+)"/.exec(attributes)?.[1] ?? '') ?? '',
    kronor: text.replace(/\s/g, ''),
  }))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('years that share a name', () => {
  it.each<{ shared: string; names: readonly string[] }>([
    { shared: 'none', names: ['2026', '2025', '2024', '2023', '2022'] },
    { shared: 'the year and the one after it', names: ['2025', '2025', '2024', '2023', '2022'] },
    { shared: 'the year and the comparison year', names: ['2026', '2025', '2025', '2023', '2022'] },
    { shared: 'the comparison year and the year before it', names: ['2026', '2025', '2024', '2024', '2022'] },
    { shared: 'the two oldest years', names: ['2026', '2025', '2024', '2023', '2023'] },
    { shared: 'every year', names: ['2025', '2025', '2025', '2025', '2025'] },
  ])('$shared: every column of the filed table has its own dates', async ({ names }) => {
    const model = await report(names)
    expect(filedRevenue(model)).toEqual([
      { dates: '2025-01-01 to 2025-12-31', kronor: '30000' },
      { dates: '2024-01-01 to 2024-12-31', kronor: '20000' },
      { dates: '2023-01-01 to 2023-12-31', kronor: '10000' },
      { dates: '2022-01-01 to 2022-12-31', kronor: '0' },
    ])
    expect(model.report.forvaltningsberattelse.flerarsoversikt.map((row) => row.year)).toEqual([...names].reverse().slice(0, 4))
  })
})
