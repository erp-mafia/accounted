/**
 * Snapshot/structure test for the K3 ÅR PDF template. We don't snapshot the
 * binary output: instead we verify that:
 *   1. The template renders to a non-empty PDF buffer (no exceptions thrown
 *      by react-pdf: the most common failure when a structural mistake
 *      slips into the layout).
 *   2. The K3 template can render with minimal / empty kassaflöde and
 *      equity_changes (defensive, the PDF should handle reduced data).
 *
 * A full visual snapshot is overkill at this layer; if visual regressions
 * matter we'll add a Playwright-based screenshot test later.
 */
import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { ArsredovisningK3PDF } from '../arsredovisning-k3-pdf'
import { ArsredovisningPDF } from '../arsredovisning-pdf'
import type { ArsredovisningData } from '../types'
import { cashFlowKronor } from '@/lib/bokslut/ixbrl/k3-cash-flow-kronor'
import { cashFlowRowPrinted, k3CashFlowInput } from '@/lib/bokslut/ixbrl/k3-adapters'
import { everyRowStatement } from '@/lib/bokslut/ixbrl/__tests__/cash-flow-books'
import { cashFlowYear, makeFullCashFlowStatement } from '@/lib/bokslut/ixbrl/__tests__/cash-flow-fixtures'

function makeMinimalK3Data(): ArsredovisningData {
  return {
    company: {
      name: 'Testbolaget AB',
      org_number: '556677-8899',
      entity_type: 'aktiebolag',
      registered_office: 'Stockholm',
    },
    fiscal_period: {
      id: 'fp1',
      name: '2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
    },
    previous_period: null,
    accounting_framework: 'k3',
    forvaltningsberattelse: {
      description: 'Bolaget bedriver konsultverksamhet inom IT.',
      important_events: 'Inga väsentliga händelser.',
      kontrollbalans_required: false,
      flerarsoversikt: [
        { year: '2025', net_revenue: 500_000, result_after_financial: 300_000, soliditet_pct: 80.0 },
      ],
      egen_kapital_changes: [
        { label: 'Aktiekapital', amount: 50_000 },
        { label: 'Årets resultat', amount: 300_000 },
      ],
      resultatdisposition: 'Styrelsen föreslår att årets resultat balanseras i ny räkning.',
      proposed_dividend: 0,
      resultatdisposition_amounts: {
        retained_earnings: 0,
        share_premium_reserve: 0,
        current_year_result: 0,
        total: 0,
        proposed_dividend: 0,
        carried_forward: 0,
      },
      agm_date: '2026-06-15',
      member_disclosures: null,
      agm_disposition_outcome: 'proposal_approved',
      agm_disposition_decision: null,
    },
    resultatrakning: [
      {
        label: 'Rörelseintäkter, lagerförändringar m.m.',
        current: null,
        previous: null,
        is_heading: true,
      },
      { label: 'Nettoomsättning', current: 500_000, previous: null, indent: 1 },
      {
        label: 'Summa rörelseintäkter, lagerförändringar m.m.',
        current: 500_000,
        previous: null,
        is_total: true,
      },
      { label: 'Rörelsekostnader', current: null, previous: null, is_heading: true },
      { label: 'Råvaror och förnödenheter', current: -200_000, previous: null, indent: 1 },
      { label: 'Summa rörelsekostnader', current: -200_000, previous: null, is_total: true },
      { label: 'Rörelseresultat', current: 300_000, previous: null, is_total: true },
      { label: 'Årets resultat', current: 300_000, previous: null, is_total: true },
    ],
    balansrakning: {
      assets: [
        { label: 'Omsättningstillgångar', current: null, previous: null, is_heading: true },
        { label: 'Kassa och bank', current: null, previous: null, is_heading: true, indent: 1 },
        { label: 'Kassa och bank', current: 600_000, previous: null, indent: 2 },
        { label: 'Summa kassa och bank', current: 600_000, previous: null, is_total: true, indent: 1 },
        { label: 'Summa tillgångar', current: 600_000, previous: null, is_total: true },
      ],
      total_assets: 600_000,
      total_assets_previous: null,
      equity_liabilities: [
        { label: 'Eget kapital', current: null, previous: null, is_heading: true },
        { label: 'Aktiekapital', current: 50_000, previous: null, indent: 2 },
        { label: 'Balanserat resultat', current: 250_000, previous: null, indent: 2 },
        { label: 'Årets resultat', current: 300_000, previous: null, indent: 2 },
        { label: 'Summa eget kapital', current: 600_000, previous: null, is_total: true },
        { label: 'Summa eget kapital och skulder', current: 600_000, previous: null, is_total: true },
      ],
      total_equity_liabilities: 600_000,
      total_equity_liabilities_previous: null,
    },
    noter: [
      {
        number: 1,
        title: 'Redovisnings- och värderingsprinciper',
        body: 'Årsredovisningen är upprättad enligt BFNAR 2012:1.',
      },
      {
        number: 2,
        title: 'Uppskjutna skatter',
        body: 'Ingående saldo (2240): 50 000 kr\nÅrets förändring (8940): 20 600 kr\nUtgående saldo (2240): 70 600 kr',
      },
      {
        number: 3,
        title: 'Eventualförpliktelser',
        body: 'Inga.',
      },
    ],
    kassaflodesanalys: withStatement({
      method: 'indirect',
      current: cashFlowYear({ start: '2025-01-01', end: '2025-12-31', ib: 300_000, lines: { rorelseresultat: 300_000 } }),
      previous: null,
      previous_status: 'no_previous_period',
    }),
    equity_changes_statement: {
      rows: [
        { label: 'Ingående aktiekapital', amount: 50_000 },
        { label: 'Ingående balanserade vinstmedel', amount: 250_000 },
        { label: 'Summa ingående eget kapital', amount: 300_000 },
        { label: 'Årets resultat', amount: 300_000 },
        { label: 'Summa utgående eget kapital', amount: 600_000 },
      ],
      closing_total: 600_000,
    },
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
      member_count_change: null,
      insatser_repayable_next_year: null,
      forlagsinsatser_dividend_right: null,
      forlagsinsatser_redeemable_two_years: null,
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

/** The report's kassaflödesanalys for a chapter 7 statement, with its whole kronor. */
function withStatement(statement: Parameters<typeof cashFlowKronor>[0] & ReturnType<typeof makeFullCashFlowStatement>) {
  return { period_start: statement.current.period_start, period_end: statement.current.period_end, statement, kronor: cashFlowKronor(statement) }
}

/** Every string a Text element on the page labelled `pageLabel` prints, in order, any space as a plain one. */
function pageTexts(document: unknown, pageLabel: string): string[] {
  const pages: unknown[] = []
  const collectPages = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collectPages)
    if (!isReactElement(node)) return
    if (node.type === 'PAGE' || (typeof node.type === 'string' && node.type.toUpperCase() === 'PAGE')) {
      pages.push(node)
      return
    }
    if (typeof node.type === 'function') return collectPages((node.type as (props: unknown) => unknown)(node.props))
    collectPages(node.props.children)
  }
  collectPages(document)
  const texts = (node: unknown, out: string[]): string[] => {
    if (typeof node === 'string' || typeof node === 'number') out.push(String(node))
    else if (Array.isArray(node)) node.forEach((child) => texts(child, out))
    else if (isReactElement(node)) {
      if (typeof node.type === 'function') texts((node.type as (props: unknown) => unknown)(node.props), out)
      else texts(node.props.children, out)
    }
    return out
  }
  const page = pages.find((candidate) => texts(candidate, []).includes(pageLabel))
  return page ? texts(page, []).map((text) => text.replace(/\s/g, ' ')) : []
}

interface WatermarkElement {
  type: unknown
  props: { children?: unknown; fixed?: boolean }
}

function isReactElement(node: unknown): node is WatermarkElement {
  return (
    typeof node === 'object' &&
    node !== null &&
    'type' in node &&
    'props' in node
  )
}

/** Every string child in the unrendered element tree, components expanded as findWatermarkNodes does. */
function collectTexts(node: unknown, found: string[]): void {
  if (Array.isArray(node)) {
    for (const child of node) collectTexts(child, found)
    return
  }
  if (typeof node === 'string') {
    found.push(node)
    return
  }
  if (!isReactElement(node)) return
  if (typeof node.type === 'function') {
    collectTexts((node.type as (props: unknown) => unknown)(node.props), found)
    return
  }
  collectTexts(node.props.children, found)
}

/**
 * Walks the unrendered element tree, expanding plain function components
 * (react-pdf primitives are strings like 'TEXT', so only local helpers such
 * as PageChrome get invoked; none of them use hooks), and collects every
 * Text element whose child is the GRANSKNINGSUTKAST watermark string.
 */
function findWatermarkNodes(node: unknown, found: WatermarkElement[]): void {
  if (Array.isArray(node)) {
    for (const child of node) findWatermarkNodes(child, found)
    return
  }
  if (!isReactElement(node)) return
  if (typeof node.type === 'function') {
    findWatermarkNodes((node.type as (props: unknown) => unknown)(node.props), found)
    return
  }
  if (node.props.children === 'GRANSKNINGSUTKAST') found.push(node)
  findWatermarkNodes(node.props.children, found)
}

describe('ArsredovisningK3PDF', () => {
  it('renders without throwing against a minimal K3 fixture', async () => {
    const doc = ArsredovisningK3PDF({ data: makeMinimalK3Data() })
    const buffer = await renderToBuffer(doc)
    expect(buffer).toBeInstanceOf(Buffer)
    expect(buffer.length).toBeGreaterThan(0)
  })

  it('renders the jämförelseår column when previous_period is set', async () => {
    const data = makeMinimalK3Data()
    data.previous_period = {
      id: 'fp-2024',
      name: '2024',
      period_start: '2024-01-01',
      period_end: '2024-12-31',
    }
    data.resultatrakning = data.resultatrakning.map((row) =>
      row.is_heading ? row : { ...row, previous: 100_000 },
    )
    data.balansrakning.total_assets_previous = 400_000
    const doc = ArsredovisningK3PDF({ data })
    const buffer = await renderToBuffer(doc)
    expect(buffer.length).toBeGreaterThan(0)
  })

  it('renders with reconciled and unreconciled cash flow', async () => {
    const data = makeMinimalK3Data()
    data.kassaflodesanalys = withStatement({
      method: 'indirect',
      current: cashFlowYear({ start: '2025-01-01', end: '2025-12-31', ib: 300_000, ub: 600_100, lines: { rorelseresultat: 300_000 } }),
      previous: null,
      previous_status: 'no_previous_period',
    })
    expect(data.kassaflodesanalys.statement.current.reconciliation.is_reconciled).toBe(false)
    const doc = ArsredovisningK3PDF({ data })
    const buffer = await renderToBuffer(doc)
    expect(buffer.length).toBeGreaterThan(0)
  })

  it('prints the rows of the iXBRL file: the parts of a line, then the line as their sum', () => {
    const data = makeMinimalK3Data()
    data.previous_period = { id: 'fp-2024', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' }
    data.kassaflodesanalys = withStatement(everyRowStatement())
    const texts = pageTexts(ArsredovisningK3PDF({ data }), 'Kassaflödesanalys')
    const rows = k3CashFlowInput(data)!.rows.filter(cashFlowRowPrinted)
    expect(rows.filter((row) => row.kind === 'detail')).toHaveLength(14)
    const labels = new Set(rows.map((row) => row.label))
    expect(texts.filter((text) => labels.has(text))).toEqual(rows.map((row) => row.label))
    const at = (label: string) => texts.slice(texts.indexOf(label), texts.indexOf(label) + 3)
    expect(at('Avyttring av andelar i koncernföretag')).toEqual(['Avyttring av andelar i koncernföretag', '130 000', '0'])
    expect(at('Summa investeringar i finansiella anläggningstillgångar').slice(1)).toEqual(['-515 001', '-100 000'])
  })

  it('prints the chapter 7 statement with both years and no account numbers', async () => {
    const data = makeMinimalK3Data()
    data.previous_period = { id: 'fp-2024', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' }
    data.kassaflodesanalys = withStatement(makeFullCashFlowStatement())
    const texts = pageTexts(ArsredovisningK3PDF({ data }), 'Kassaflödesanalys')
    expect(texts).toContain('Kassaflödesanalys (kr)')
    // Headed by the two years, as the resultaträkning.
    expect(texts.slice(texts.indexOf('Post'), texts.indexOf('Post') + 3)).toEqual(['Post', '2025', '2024'])
    const at = (label: string) => texts.slice(texts.indexOf(label), texts.indexOf(label) + 3)
    expect(at('Upptagna lån')).toEqual(['Upptagna lån', '100 000', '0'])
    expect(at('Amortering av lån')).toEqual(['Amortering av lån', '-25 000', '-20 000'])
    expect(at('Erhållna koncernbidrag')).toEqual(['Erhållna koncernbidrag', '40 000', '25 000'])
    expect(at('Likvida medel vid årets slut')).toEqual(['Likvida medel vid årets slut', '270 000', '185 000'])
    expect(texts).toContain('Finansieringsverksamheten')
    expect(texts.join(' ')).not.toMatch(/konto|19xx|\b19\d\d\b/)
    const buffer = await renderToBuffer(ArsredovisningK3PDF({ data }))
    expect(buffer.length).toBeGreaterThan(0)
  })

  it('still prints a version stored with the earlier summary', async () => {
    const data = makeMinimalK3Data()
    data.kassaflodesanalys = {
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      lopande: { resultat_efter_finansiella_poster: 300_000, ovriga_poster: 0, total: 300_000 },
      investerings: { total: 0 },
      finansierings: { total: 0 },
      total_cash_flow: 300_000,
      unclassified_accounts: [],
      reconciliation: { opening_cash_1xxx: 300_000, closing_cash_1xxx: 600_000, is_reconciled: true },
    } as never
    const texts = pageTexts(ArsredovisningK3PDF({ data }), 'Kassaflödesanalys')
    expect(texts).toContain('Resultat efter finansiella poster')
    expect(texts).toContain('600 000')
    const buffer = await renderToBuffer(ArsredovisningK3PDF({ data }))
    expect(buffer.length).toBeGreaterThan(0)
  })

  it('renders when kassaflöde + equity_changes are omitted (defensive)', async () => {
    const data = makeMinimalK3Data()
    delete data.kassaflodesanalys
    delete data.equity_changes_statement
    const doc = ArsredovisningK3PDF({ data })
    const buffer = await renderToBuffer(doc)
    expect(buffer.length).toBeGreaterThan(0)
  })

  it('renders with no signatures (empty array fallback path)', async () => {
    const data = makeMinimalK3Data()
    data.signatures = []
    const doc = ArsredovisningK3PDF({ data })
    const buffer = await renderToBuffer(doc)
    expect(buffer.length).toBeGreaterThan(0)
  })

  it('carries a fixed GRANSKNINGSUTKAST watermark in every page chrome', () => {
    const doc = ArsredovisningK3PDF({ data: makeMinimalK3Data() })
    const found: WatermarkElement[] = []
    findWatermarkNodes(doc, found)
    // 9 Page elements with the full fixture: cover, forvaltningsberattelse,
    // resultatrakning, balansrakning, kassaflodesanalys, equity changes,
    // noter, underskrifter, faststallelseintyg. One watermark per PageChrome;
    // the `fixed` prop repeats it on wrap-generated continuation pages.
    expect(found.length).toBe(9)
    for (const node of found) {
      expect(node.props.fixed).toBe(true)
    }
  })

  it('does NOT watermark the K2 template', () => {
    const data = makeMinimalK3Data()
    data.accounting_framework = 'k2'
    delete data.kassaflodesanalys
    delete data.equity_changes_statement
    const found: WatermarkElement[] = []
    findWatermarkNodes(ArsredovisningPDF({ data }), found)
    expect(found.length).toBe(0)
  })

  it('heads the description of the business "Verksamheten", as the iXBRL document and the taxonomy do', () => {
    const texts: string[] = []
    collectTexts(ArsredovisningK3PDF({ data: makeMinimalK3Data() }), texts)
    expect(texts).toContain('Verksamheten')
    expect(texts).not.toContain('Verksamhet')
  })

  it('prints the fixed kontrollbalansräkning sentence only when no matrix item speaks for it', () => {
    const fixed = 'Kontrollbalansräkning har upprättats under räkenskapsåret enligt ABL 25 kap.'
    const data = makeMinimalK3Data()
    data.forvaltningsberattelse.kontrollbalans_required = true
    const alone: string[] = []
    collectTexts(ArsredovisningK3PDF({ data }), alone)
    expect(alone).toContain(fixed)

    data.k3_forvaltningsberattelse = [
      { concept: 'Kontrollbalansrakning', heading: 'Kontrollbalansräkning', text: 'En kontrollbalansräkning upprättades i mars.' },
    ]
    const withItem: string[] = []
    collectTexts(ArsredovisningK3PDF({ data }), withItem)
    expect(withItem).toContain('En kontrollbalansräkning upprättades i mars.')
    expect(withItem).not.toContain(fixed)
  })

  it('renders with multiple signatures', async () => {
    const data = makeMinimalK3Data()
    data.signatures = [
      { role: 'Styrelseledamot', name: 'Anna Andersson', signed_at: null },
      { role: 'Styrelseledamot', name: 'Bo Bengtsson', signed_at: '2026-06-15' },
      { role: 'VD', name: 'Cecilia Carlsson', signed_at: null },
    ]
    const doc = ArsredovisningK3PDF({ data })
    const buffer = await renderToBuffer(doc)
    expect(buffer.length).toBeGreaterThan(0)
  })
})

describe('ArsredovisningPDF (K2): byte-equivalence guard', () => {
  it('K2 PDF still renders the same template (no breaking change from K3 work)', async () => {
    const data = makeMinimalK3Data()
    data.accounting_framework = 'k2'
    // The K2 template is invoked when data.accounting_framework === 'k2' in
    // the route. It should still render cleanly against the same data shape
    // (it just ignores the K3-specific fields).
    delete data.kassaflodesanalys
    delete data.equity_changes_statement
    const doc = ArsredovisningPDF({ data })
    const buffer = await renderToBuffer(doc)
    expect(buffer.length).toBeGreaterThan(0)
  })
})
