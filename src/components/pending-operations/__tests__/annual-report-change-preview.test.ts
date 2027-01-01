/**
 * The approval card of an edit of the årsredovisning. The generic card showed
 * a changed field only under a label it had, and it had none for most of
 * these: a proposed dividend or a comparison figure was approved without
 * being seen. The card is built here from the dry run that is staged, so what
 * is tested is what the approver reads.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { complianceShape, narrativeShape } from '@/lib/bokslut/arsredovisning/workflow-schemas'
import { updateArsredovisningCompliance, updateArsredovisningNarrative } from '@/lib/bokslut/arsredovisning/workflow-service'
import type { OperationContext } from '@/lib/operations/types'
import { formatCurrency } from '@/lib/utils'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('next-intl', async () => {
  const catalog = (await import('@/messages/sv.json')).default as Record<string, unknown>
  const useTranslations = (namespace: string) => {
    const lookup = (key: string): unknown =>
      [namespace, ...key.split('.')].reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog)
    const t = (key: string, values?: Record<string, unknown>) => {
      const text = lookup(key)
      return typeof text === 'string' ? text.replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name])) : key
    }
    return Object.assign(t, { has: (key: string) => typeof lookup(key) === 'string' })
  }
  return { useTranslations, useLocale: () => 'sv' }
})

const { OperationPreview } = await import('../OperationPreview')

const COMPANY = 'company-1'
const YEAR = { id: 'fp-2', company_id: COMPANY, name: '2025', period_start: '2025-07-01', period_end: '2026-06-30' }
const ENTRY = '11111111-1111-4111-8111-111111111111'

function context(tables: Record<string, LedgerRow[]>): OperationContext {
  const db = createLedgerFakeDb({
    companyId: COMPANY,
    tables: {
      fiscal_periods: [{ ...YEAR, id: 'fp-1', period_start: '2025-01-01', period_end: '2025-06-30' }, YEAR],
      ...tables,
    },
  })
  return { supabase: db.supabase, companyId: COMPANY, userId: 'user-1' } as unknown as OperationContext
}

/** What the markup reads as: a tag that closes an element parts the words around it. */
const text = (html: string) =>
  html
    .split(/(<[^>]*>)/)
    .map((piece, index) => (index % 2 === 0 ? piece : /^<\/(span|dd|dt|p|div|del|ins)>$/.test(piece) ? ' ' : ''))
    .join('')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
const plain = (value: string) => value.replace(/\s+/g, ' ')
const card = (operation_type: string, preview_data: Record<string, unknown>, template = false) =>
  text(renderToStaticMarkup(createElement(OperationPreview, { op: { operation_type, preview_data }, detail: template, template })))

async function staged(run: Promise<unknown>): Promise<Record<string, unknown>> {
  const outcome = (await run) as { ok: boolean; preview: Record<string, unknown> }
  expect(outcome.ok).toBe(true)
  // As the pending operation keeps it.
  return JSON.parse(JSON.stringify(outcome.preview))
}

const narrativeRow = (fields: LedgerRow): LedgerRow => ({ company_id: COMPANY, fiscal_period_id: YEAR.id, ...fields })

async function narrativeCard(stored: LedgerRow, input: Record<string, unknown>, tables: Record<string, LedgerRow[]> = {}) {
  const ctx = context({ arsredovisning_narratives: [narrativeRow(stored)], ...tables })
  return card('update_arsredovisning_narrative', await staged(updateArsredovisningNarrative(ctx, YEAR.id, input as never, { dryRun: true })))
}

async function complianceCard(stored: LedgerRow, input: Record<string, unknown>) {
  const ctx = context({ annual_report_profiles: [narrativeRow(stored)] })
  return card('update_arsredovisning_compliance', await staged(updateArsredovisningCompliance(ctx, YEAR.id, input as never, { dryRun: true })))
}

describe('the approval card of an edit of the årsredovisning', () => {
  it('states the räkenskapsår by its dates, which tell two years of one name apart', async () => {
    expect(await narrativeCard({}, { description: 'Konsultverksamhet.' })).toContain('2025 (2025-07-01 till 2026-06-30)')
  })

  it('shows a text and an amount with what they replace, and a cleared one as cleared', async () => {
    const html = await narrativeCard(
      { description: 'Handel med cyklar.', proposed_dividend: 50_000, securities_pledged: 'Företagsinteckning 500 000 kr.' },
      { description: 'Handel med cyklar och service.', proposed_dividend: 150_000, securities_pledged: null },
    )
    expect(html).toContain('Handel med cyklar. → Handel med cyklar och service.')
    expect(html).toContain(plain(`Föreslagen utdelning ${formatCurrency(50_000)} → ${formatCurrency(150_000)}`))
    expect(html).toContain('Ställda säkerheter Företagsinteckning 500 000 kr. → Ingen egen text')
  })

  it('shows a long text whole', async () => {
    const long = `${'Bolaget säljer cyklar. '.repeat(100)}Sista meningen.`
    expect(await narrativeCard({}, { description: long })).toContain('Sista meningen.')
  })

  it('shows each comparison figure and each stated year that changes, and none that does not', async () => {
    const stated = { period_start: '2023-01-01', net_revenue: 100_000, result_after_financial: 5_000, soliditet_pct: 40 }
    const db = { comparison_figures: { Nettoomsattning: 900_000, Kundfordringar: 20_000 }, flerarsoversikt_years: { '2023-12-31': stated } }
    const { narrativeChangeRows } = await import('@/lib/bokslut/arsredovisning/change-preview')
    const rows = await narrativeChangeRows(context({}).supabase, COMPANY, db as never, {
      comparison_figures: { Nettoomsattning: 950_000, Kundfordringar: 20_000 },
      flerarsoversikt_years: { '2023-12-31': { ...stated, soliditet_pct: 41.5 } },
    })
    const html = card('update_arsredovisning_narrative', { change_rows: rows })
    expect(html).toContain(plain(`Nettoomsättning ${formatCurrency(900_000)} → ${formatCurrency(950_000)}`))
    expect(html).toContain('2023-12-31: Soliditet (%) 40 % → 41,5 %')
    expect(html).not.toContain('Kundfordringar')
    expect(html).not.toContain('Resultat efter finansiella poster')
  })

  it('names the question, the verifikat and the row of the note that change', async () => {
    const html = await narrativeCard(
      { disclosure_answers: { 'pr.intakter': { choice: 'varor' } }, fixed_asset_note_rows: null, equity_movement_overrides: {} },
      {
        disclosure_answers: { 'pr.intakter': { choice: 'tjanster' } },
        fixed_asset_note_rows: { ByggnaderMark: { 'cost.omrakningsdifferenser': 7_000 } },
        equity_movement_overrides: { [ENTRY]: 'rattelse_av_fel' },
      },
      {
        journal_entries: [
          { id: ENTRY, company_id: COMPANY, voucher_series: 'A', voucher_number: 12, entry_date: '2025-09-30', description: 'Rättad hyra' },
        ],
      },
    )
    expect(html).toContain('Intäkter: Vad kommer nettoomsättningen från? Försäljning av varor → Tjänsteuppdrag på löpande räkning')
    expect(html).toContain(plain(`Byggnader och mark: anskaffningsvärden, omräkningsdifferenser Ej angivet → ${formatCurrency(7_000)}`))
    expect(html).toContain('A12 2025-09-30 Rättad hyra Ej angivet → Effekt av rättelse av fel')
  })

  it('names each note by its title, and says which framework a note 1 is for', async () => {
    const html = await narrativeCard(
      { note_overrides: { redovisningsprinciper: 'Bolaget följer K3.' } },
      { note_overrides: { redovisningsprinciper: null, redovisningsprinciper_k2: 'Bolaget följer K2.', vasentliga_handelser_efter_balansdagen: 'En ny butik.' } },
    )
    expect(html).toContain('Redovisnings- och värderingsprinciper (K3) Bolaget följer K3. → Ingen egen text')
    expect(html).toContain('Redovisnings- och värderingsprinciper (K2) Ingen egen text → Bolaget följer K2.')
    expect(html).toContain('Väsentliga händelser efter balansdagen Ingen egen text → En ny butik.')
  })

  it("says when a note text is saved and the year's årsredovisning does not print it", async () => {
    const framework = (fields: LedgerRow) => ({
      fiscal_period_frameworks: [{ company_id: COMPANY, fiscal_period_id: YEAR.id, change_reason: null, ...fields }],
    })
    const K2_NOTE = { note_overrides: { redovisningsprinciper_k2: 'Bolaget följer K2.' } }
    const K3_NOTE = { note_overrides: { redovisningsprinciper: 'Bolaget följer K3.' } }
    const NOT_PRINTED = sv.annualReportChanges.not_printed
    // A year that switched to K2: its note 1 states the reasons.
    expect(await narrativeCard({}, K2_NOTE, framework({ framework: 'k2', change_reason: 'Bolaget har blivit mindre.' }))).toContain(NOT_PRINTED)
    // A text for the other framework.
    expect(await narrativeCard({}, K3_NOTE, framework({ framework: 'k2' }))).toContain(NOT_PRINTED)
    expect(await narrativeCard({}, K2_NOTE, framework({ framework: 'k2' }))).not.toContain(NOT_PRINTED)
    expect(await narrativeCard({}, K3_NOTE, framework({ framework: 'k3' }))).not.toContain(NOT_PRINTED)
    // A text taken away has nothing to print.
    expect(await narrativeCard(K3_NOTE, { note_overrides: { redovisningsprinciper: null } }, framework({ framework: 'k2' }))).not.toContain(NOT_PRINTED)
  })

  it('lists every classification of an edit with very many, and reads the names of the first 200 only', async () => {
    const { narrativeChangeRows } = await import('@/lib/bokslut/arsredovisning/change-preview')
    const ids = Array.from({ length: 450 }, (_, index) => `${String(index).padStart(8, '0')}-1111-4111-8111-111111111111`)
    const { supabase } = context({ journal_entries: [] })
    const reads = vi.spyOn(supabase, 'from')
    const rows = await narrativeChangeRows(supabase, COMPANY, null, {
      equity_movement_overrides: Object.fromEntries(ids.map((id) => [id, 'rattelse_av_fel'])),
    } as never)
    expect(rows.map((row) => row.part)).toEqual(ids)
    expect(reads).toHaveBeenCalledTimes(2)
  })

  it('says of a value sent as it is stored that it is unchanged', async () => {
    expect(await narrativeCard({ agm_date: '2026-10-01' }, { agm_date: '2026-10-01' })).toContain('2026-10-01 (oförändrat)')
  })

  it('keeps the lines of a long text that is sent as it is stored', () => {
    const description = 'Bolaget säljer cyklar.\nVerkstaden öppnade i mars.'
    const rows = [{ field: 'description', before: description, after: description, unchanged: true }]
    const op = { operation_type: 'update_arsredovisning_narrative', preview_data: { change_rows: rows } }
    expect(renderToStaticMarkup(createElement(OperationPreview, { op }))).toMatch(
      /<span class="[^"]*whitespace-pre-wrap[^"]*"[^>]*>Bolaget säljer cyklar\.\nVerkstaden öppnade i mars\. \(oförändrat\)<\/span>/,
    )
  })

  it('tells a blank text, which prints nothing, from no text, which the report fills in', async () => {
    const html = await narrativeCard(
      { description: 'Handel med cyklar.' },
      { description: null, important_events: '  ', contingent_liabilities: '', medelantal_anstallda_override: null },
    )
    expect(html).toContain('Verksamhetsbeskrivning Handel med cyklar. → Ingen egen text')
    expect(html).toContain('Väsentliga händelser under räkenskapsåret Ingen egen text → Tom text')
    expect(html).toContain('Eventualförpliktelser Oförändrat')
    expect(html).toContain('Medelantal anställda Oförändrat')
  })

  it('says of a confirmation given again that it is, for its time is new', async () => {
    expect(await complianceCard({ narrative_confirmed_at: '2026-08-01T10:00:00Z' }, { narrative_confirmed: true })).toContain(
      'Texterna är granskade Ja (bekräftas på nytt)',
    )
  })

  it('sets a value under a label it does not fit beside, in the review panel', async () => {
    const ctx = context({ arsredovisning_narratives: [narrativeRow({})] })
    const preview_data = await staged(
      updateArsredovisningNarrative(ctx, YEAR.id, { proposed_dividend: 1, kassaflodesanalys_omission_confirmed: true } as never, { dryRun: true }),
    )
    const html = renderToStaticMarkup(
      createElement(OperationPreview, { op: { operation_type: 'update_arsredovisning_narrative', preview_data }, detail: true, template: true }),
    )
    const labelClass = (label: string) => html.match(new RegExp(`<dt class="([^"]*)">${label}`))?.[1]
    expect(labelClass('Föreslagen utdelning')).toContain('shrink-0')
    expect(labelClass('Bekräftat att bolaget inte är ett större företag')).not.toContain('shrink-0')
  })

  it('shows the compliance answers in words, with the confirmations and what an answer clears', async () => {
    const html = await complianceCard(
      {
        is_parent_company: true,
        parent_group_size: 'small',
        prepares_consolidated_accounts: null,
        auditor_opinion: null,
        narrative_confirmed_at: null,
      },
      { is_parent_company: false, auditor_opinion: 'modified', narrative_confirmed: true },
    )
    expect(html).toContain('Moderföretag Ja → Nej')
    expect(html).toContain('Koncernens storlek Mindre koncern → Ej angivet')
    expect(html).not.toContain('Upprättar koncernredovisning')
    expect(html).toContain('Vad revisionsberättelsen säger Ej angivet → Med modifierade uttalanden')
    expect(html).toContain('Texterna är granskade Nej → Ja')
  })

  it.each([false, true])('shows what was sent for an edit staged before the card stated the changes (template: %s)', (template) => {
    const html = card(
      'update_arsredovisning_narrative',
      {
        fiscal_period_id: YEAR.id,
        fields: ['proposed_dividend', 'comparison_figures', 'agm_date'],
        changes: { proposed_dividend: 150_000, comparison_figures: { Nettoomsattning: 950_000, Kundfordringar: null }, agm_date: null },
      },
      template,
    )
    expect(html).toContain(plain(`Föreslagen utdelning ${formatCurrency(150_000)}`))
    expect(html).toContain(plain(`Nettoomsattning ${formatCurrency(950_000)}`))
    expect(html).toContain('Kundfordringar Inget eget värde')
    expect(html).toContain('Datum för årsstämman Ej angivet')
  })

  it('shows what a "not a parent company" staged before that clears', () => {
    const html = card('update_arsredovisning_compliance', {
      changes: { is_parent_company: false },
      clears: ['parent_group_size', 'prepares_consolidated_accounts'],
    })
    expect(html).toContain('Moderföretag Nej')
    expect(html).toContain('Koncernens storlek Ej angivet')
    expect(html).toContain('Upprättar koncernredovisning Ej angivet')
  })

  it('has a name for every field an edit can change, in both languages', () => {
    const fields = [...Object.keys(narrativeShape), ...Object.keys(complianceShape)]
    for (const catalog of [sv, en]) {
      expect(fields.filter((field) => !(field in catalog.annualReportChanges.field))).toEqual([])
    }
  })
})
