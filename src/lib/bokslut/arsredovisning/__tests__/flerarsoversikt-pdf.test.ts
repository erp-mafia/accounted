/**
 * The flerårsöversikt in the rendered K2 and K3 PDFs: one row per key figure
 * and one column per year, the newest year first (flerarsoversiktTable);
 * whole kronor by default, thousands of kronor when the year asks for it
 * (forvaltningsberattelse.flerarsoversikt_tkr). The tkr figures are the ones
 * the iXBRL document tags (roundThousands), so the PDF and the filed document
 * state the same numbers; the statements stay in whole kronor.
 */
import { describe, expect, it } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { ArsredovisningPDF } from '../arsredovisning-pdf'
import { ArsredovisningK3PDF } from '../arsredovisning-k3-pdf'
import { FlerarsoversiktPdfTable } from '../flerarsoversikt-pdf'
import type { ArsredovisningData, FlerarsoversiktRow } from '../types'
import { pdfTextStrings } from '@/tests/pdf-text'

const RENDER_TIMEOUT = 30_000

function report(framework: 'k2' | 'k3', tkr: boolean | undefined): ArsredovisningData {
  return {
    company: { name: 'Testbolaget AB', org_number: '556677-8899', entity_type: 'aktiebolag', registered_office: 'Stockholm' },
    fiscal_period: { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    previous_period: null,
    accounting_framework: framework,
    forvaltningsberattelse: {
      description: 'Bolaget bedriver konsultverksamhet.',
      important_events: 'Inga väsentliga händelser.',
      kontrollbalans_required: false,
      // An exact zero and a loss on a half, an amount under 500 kr, an exact half and a loss.
      flerarsoversikt: [
        { year: '2023', net_revenue: 0, result_after_financial: -1_500, soliditet_pct: 100 },
        { year: '2024', net_revenue: 400, result_after_financial: 400, soliditet_pct: 98.4 },
        { year: '2025', net_revenue: 2_650_500, result_after_financial: -4_684, soliditet_pct: 81.6 },
      ],
      ...(tkr === undefined ? {} : { flerarsoversikt_tkr: tkr }),
      egen_kapital_changes: [{ label: 'Aktiekapital', amount: 25_000 }],
      resultatdisposition: 'Styrelsen föreslår att årets resultat balanseras i ny räkning.',
      proposed_dividend: 0,
      resultatdisposition_amounts: {
        retained_earnings: 400,
        share_premium_reserve: 0,
        current_year_result: -4_684,
        total: -4_284,
        proposed_dividend: 0,
        carried_forward: -4_284,
      },
      agm_date: null,
      member_disclosures: null,
      agm_disposition_outcome: null,
      agm_disposition_decision: null,
    },
    resultatrakning: [{ label: 'Nettoomsättning', current: 2_650_500, previous: null, indent: 1 }],
    balansrakning: {
      assets: [],
      total_assets: 20_716,
      total_assets_previous: null,
      equity_liabilities: [],
      total_equity_liabilities: 20_716,
      total_equity_liabilities_previous: null,
    },
    noter: [],
    signatures: [],
    warnings: [],
    disclosures: {
      long_term_debt_over_five_years: null,
      securities_pledged: null,
      contingent_liabilities: null,
      parent_company_name: null,
      parent_company_org_number: null,
      parent_company_city: null,
      medelantal_anstallda_override: null,
      omit_kassaflodesanalys: false,
      kassaflodesanalys_omission_confirmed: false,
      confirmations: {
        long_term_debt_over_five_years: true,
        securities_pledged: true,
        contingent_liabilities: true,
        parent_company: true,
      },
    },
  }
}

const TEMPLATES = [
  ['K2', 'k2', ArsredovisningPDF],
  ['K3', 'k3', ArsredovisningK3PDF],
] as const

/** The text of every page, sorted: the page streams of two renders come in no fixed order. */
async function pages(element: Parameters<typeof renderToBuffer>[0]): Promise<string[]> {
  return pdfTextStrings(await renderToBuffer(element)).sort()
}

async function text(element: Parameters<typeof renderToBuffer>[0]): Promise<string> {
  return (await pages(element)).join('\n')
}

type Element = { props: { style?: unknown; children?: unknown } }
/** Every element of a rendered tree, depth first. */
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as Element
  return [element, ...elements(element.props.children)]
}
/**
 * The overview table's lines as [text, style] cells: the header (a blank
 * corner, then the years), then one line per key figure (its heading, then
 * a cell per year). Spaces as the PDF text has them.
 */
function overviewCells(rows: readonly FlerarsoversiktRow[], tkr = false): Array<Array<[string, unknown]>> {
  const table = FlerarsoversiktPdfTable({ rows, tkr }) as Element
  const [header, body] = table.props.children as [Element, Element[]]
  return [header, ...body].map((line) =>
    elements(line.props.children).map((cell): [string, unknown] => [String(cell.props.children).replace(/\s/g, ' '), cell.props.style]),
  )
}

describe.each(TEMPLATES)('flerårsöversikt in the %s PDF', (_name, framework, Template) => {
  it('prints a row per key figure and a column per year, the newest year first, in whole kronor by default', async () => {
    const pdf = await text(Template({ data: report(framework, undefined) }))
    expect(pdf).not.toContain('Flerårsöversikt (tkr)')
    // The heading, the years from 2025 back, then each figure with its years in that order.
    expect(pdf).toContain(
      'Flerårsöversikt (kr) 202520242023' +
        'Nettoomsättning2 650 5004000' +
        'Resultat efter finansiella poster-4 684400-1 500' +
        'Soliditet (%)81,698,4100,0',
    )
  }, RENDER_TIMEOUT)

  it('prints the same with the choice off', async () => {
    const off = await pages(Template({ data: report(framework, false) }))
    expect(off).toEqual(await pages(Template({ data: report(framework, undefined) })))
  }, RENDER_TIMEOUT)

  it('prints thousands of kronor when the year asks for it, a half away from zero', async () => {
    const pdf = await text(Template({ data: report(framework, true) }))
    expect(pdf).not.toContain('Flerårsöversikt (kr)')
    // 2 650 500 kr, 400 kr and 0 kr; -4 684 kr, 400 kr and -1 500 kr.
    expect(pdf).toContain(
      'Flerårsöversikt (tkr) 202520242023' +
        'Nettoomsättning2 65100' +
        'Resultat efter finansiella poster-50-2' +
        'Soliditet (%)81,698,4100,0',
    )
    // The statements stay in whole kronor.
    expect(pdf).toContain('Resultaträkning (kr)')
    expect(pdf).toContain('2 650 500')
  }, RENDER_TIMEOUT)

  it('prints the four years of a full overview, the year itself leftmost', async () => {
    const data = report(framework, undefined)
    data.forvaltningsberattelse.flerarsoversikt = [
      { year: '2022', net_revenue: 1_000, result_after_financial: 100, soliditet_pct: 10 },
      ...data.forvaltningsberattelse.flerarsoversikt,
    ]
    expect(await text(Template({ data }))).toContain(
      'Flerårsöversikt (kr) 2025202420232022' +
        'Nettoomsättning2 650 50040001 000' +
        'Resultat efter finansiella poster-4 684400-1 500100' +
        'Soliditet (%)81,698,4100,010,0',
    )
  }, RENDER_TIMEOUT)
})

describe('the flerårsöversikt PDF table', () => {
  it('heads the rows with the figures and the columns with the years, every cell under its year', () => {
    const [header, ...lines] = overviewCells(report('k2', undefined).forvaltningsberattelse.flerarsoversikt)
    expect(header.map(([text]) => text)).toEqual([' ', '2025', '2024', '2023'])
    expect(lines.map((cells) => cells.map(([text]) => text))).toEqual([
      ['Nettoomsättning', '2 650 500', '400', '0'],
      ['Resultat efter finansiella poster', '-4 684', '400', '-1 500'],
      ['Soliditet (%)', '81,6', '98,4', '100,0'],
    ])
    // A year's cells are laid out as its heading is: right-aligned in the same width.
    for (const cells of lines) {
      expect(cells[0][1]).toBe(header[0][1])
      for (let column = 1; column < header.length; column++) expect(cells[column][1]).toBe(header[column][1])
    }
  })

  it('prints "-" for a year without soliditet', () => {
    const rows = report('k2', undefined).forvaltningsberattelse.flerarsoversikt.map((row, index) =>
      index === 0 ? { ...row, soliditet_pct: null } : row,
    )
    expect(overviewCells(rows).at(-1)?.map(([text]) => text)).toEqual(['Soliditet (%)', '81,6', '98,4', '-'])
  })
})

describe('balansomslutning in the K3 PDF', () => {
  /** The K3 report with each year's balansomslutning, oldest first; undefined leaves a year without one. */
  function withTotals(totals: Array<number | undefined>, tkr?: boolean): ArsredovisningData {
    const data = report('k3', tkr)
    data.forvaltningsberattelse.flerarsoversikt = data.forvaltningsberattelse.flerarsoversikt.map((row, index) =>
      totals[index] === undefined ? row : { ...row, balance_sheet_total: totals[index] },
    )
    return data
  }

  it('prints a total, a real 0 and "-" for a year without one, in the row under its heading', async () => {
    // 2023 has no total (its trial balance failed to load), 2024 had no
    // assets, 2025 has 20 716 kr.
    const data = withTotals([undefined, 0, 20_716])
    const pdf = await text(ArsredovisningK3PDF({ data }))
    // Between resultat efter finansiella poster and soliditet, newest year first.
    expect(pdf).toContain(
      'Resultat efter finansiella poster-4 684400-1 500' + 'Balansomslutning20 7160-' + 'Soliditet (%)81,698,4100,0',
    )
    const [, ...lines] = overviewCells(data.forvaltningsberattelse.flerarsoversikt)
    expect(lines.map((cells) => cells[0][0])).toEqual([
      'Nettoomsättning',
      'Resultat efter finansiella poster',
      'Balansomslutning',
      'Soliditet (%)',
    ])
    expect(lines[2].map(([text]) => text)).toEqual(['Balansomslutning', '20 716', '0', '-'])
  }, RENDER_TIMEOUT)

  it('prints the totals in thousands of kronor when the year asks for it', async () => {
    const pdf = await text(ArsredovisningK3PDF({ data: withTotals([undefined, 0, 20_716], true) }))
    // 20 716 kr is 21 tkr; the real 0 and the missing year as in kronor.
    expect(pdf).toContain('Balansomslutning210-')
  }, RENDER_TIMEOUT)

  it('prints no row when no year has a total', async () => {
    const data = report('k3', undefined)
    expect(await text(ArsredovisningK3PDF({ data }))).not.toContain('Balansomslutning')
    expect(overviewCells(data.forvaltningsberattelse.flerarsoversikt).slice(1).map((cells) => cells[0][0])).toEqual([
      'Nettoomsättning',
      'Resultat efter finansiella poster',
      'Soliditet (%)',
    ])
  }, RENDER_TIMEOUT)
})

describe('formatPdfPercent', () => {
  it('prints one decimal with a decimal comma and an ASCII minus', async () => {
    const { formatPdfPercent } = await import('../pdf-format')
    expect(formatPdfPercent(42.14)).toBe('42,1')
    expect(formatPdfPercent(-4.24)).toBe('-4,2')
    expect(formatPdfPercent(100)).toBe('100,0')
    expect(formatPdfPercent(-0.01)).toBe('0,0')
  })
})
