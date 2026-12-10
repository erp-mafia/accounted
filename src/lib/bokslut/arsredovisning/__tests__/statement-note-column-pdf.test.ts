/**
 * The Not column in the rendered K2 and K3 PDFs: the resultaträkning and
 * balansräkning print the note numbers their rows carry (note-references.ts)
 * between the post and the amounts, under the heading "Not"; a report whose
 * rows carry none (a version saved before the column) prints as before.
 */
import { describe, expect, it } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { makeCompleteFixedAssetNoteInput } from '@/lib/bokslut/ixbrl/__tests__/fixtures'
import { pdfTextStrings } from '@/tests/pdf-text'
import { ArsredovisningPDF } from '../arsredovisning-pdf'
import { ArsredovisningK3PDF } from '../arsredovisning-k3-pdf'
import { applyNoteReferences } from '../note-references'
import { buildBrRows, buildRrRows, type StatementMapping } from '../statement-rows'
import type { ArsredovisningData, NoteEntry } from '../types'

const RENDER_TIMEOUT = 30_000

/** The fixture company with machines and a long-term loan, its notes numbered as the notes section numbers them. */
function report(framework: 'k2' | 'k3', references: boolean): ArsredovisningData {
  const input = makeCompleteFixedAssetNoteInput()
  const mapping: StatementMapping = { rr: input.rr, br: input.br, totals: input.totals }
  const notes: NoteEntry[] = [
    { number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'K2.' },
    { number: 2, title: 'Aktiekapital', body: 'Aktiekapital: 25 000 kr.' },
    {
      number: 3,
      title: 'Anläggningstillgångar',
      body: 'Maskiner och andra tekniska anläggningar',
      fixedAssets: input.noter.find((note) => note.title === 'Anläggningstillgångar')!.fixedAssets,
    },
    { number: 4, title: 'Medelantal anställda', body: 'Under räkenskapsåret har medeltalet anställda uppgått till 2.' },
    { number: 5, title: 'Långfristiga skulder', body: 'Inga skulder förfaller till betalning senare än fem år efter balansdagen.' },
  ]
  const br = buildBrRows(mapping)
  const data: ArsredovisningData = {
    company: { name: 'Testbolaget AB', org_number: '556999-9997', entity_type: 'aktiebolag', registered_office: 'Sundsvall' },
    fiscal_period: { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    previous_period: { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
    accounting_framework: framework,
    forvaltningsberattelse: {
      description: 'Bolaget bedriver konsultverksamhet.',
      important_events: 'Inga väsentliga händelser.',
      kontrollbalans_required: false,
      flerarsoversikt: [],
      egen_kapital_changes: [],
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
      agm_date: null,
      member_disclosures: null,
      agm_disposition_outcome: null,
      agm_disposition_decision: null,
    },
    resultatrakning: buildRrRows(mapping),
    balansrakning: {
      assets: br.assets,
      total_assets: input.totals.tillgangar.current,
      total_assets_previous: input.totals.tillgangar.previous,
      equity_liabilities: br.equityLiabilities,
      total_equity_liabilities: input.totals.egetKapitalSkulder.current,
      total_equity_liabilities_previous: input.totals.egetKapitalSkulder.previous,
    },
    noter: notes,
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
  if (references) applyNoteReferences(data, { mapping })
  return data
}

async function text(element: Parameters<typeof renderToBuffer>[0]): Promise<string> {
  return pdfTextStrings(await renderToBuffer(element)).sort().join('\n')
}

const TEMPLATES = [
  ['K2', 'k2', ArsredovisningPDF],
  ['K3', 'k3', ArsredovisningK3PDF],
] as const

describe.each(TEMPLATES)('the Not column in the %s PDF', (_name, framework, Template) => {
  it('prints the note number between the post and its amounts, under "Not"', async () => {
    const pdf = await text(Template({ data: report(framework, true) }))
    // Head rows: post, Not, the two years.
    expect(pdf).toContain('PostNot20252024')
    expect(pdf).toContain('PostNot2025-12-312024-12-31')
    // Medelantal anställda (Not 4) at Personalkostnader, the machines (Not 3), aktiekapital (Not 2), the loan (Not 5).
    expect(pdf).toContain('Personalkostnader4-525 660-150 000')
    expect(pdf).toContain('Maskiner och andra tekniska anläggningar32 926 5002 020 000')
    expect(pdf).toContain('Aktiekapital225 00025 000')
    expect(pdf).toContain('Övriga skulder till kreditinstitut52 926 5002 020 000')
    // A line no note is about has an empty Not cell.
    expect(pdf).toContain('Nettoomsättning1 000 000500 000')
    // The headings the numbers name.
    expect(pdf).toContain('Not 4: Medelantal anställda')
  }, RENDER_TIMEOUT)

  it('prints no Not column for rows that carry no note numbers', async () => {
    const pdf = await text(Template({ data: report(framework, false) }))
    expect(pdf).toContain('Post20252024')
    expect(pdf).not.toContain('PostNot')
    expect(pdf).toContain('Personalkostnader-525 660-150 000')
  }, RENDER_TIMEOUT)
})
