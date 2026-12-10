/**
 * K3 AB årsredovisning → iXBRL 1.1 XHTML document (entry point K3 AB risbs
 * 2021-10-31, revised 2026-08-31).
 *
 * The same envelope, title page, fastställelseintyg, flerårsöversikt,
 * resultatdisposition, notes and signatures as the K2 document (layout.ts,
 * sections.ts), with what K3 has of its own, following Bolagsverket's
 * official K3 example 3 (2021):
 *   - allmän information without BeloppsformatList (not in K3) and with the
 *     amounts sentence tagged as MatEnhet;
 *   - förvaltningsberättelse in K3 concepts: VerksamhetenArtInriktning,
 *     ViktigaForhallandenVasentligaHandelser, the K3 3.7 items the
 *     disclosure matrix produces, Kontrollbalansrakning;
 *   - the specification of changes in equity per equity post (fscie
 *     concepts ForandringEgetKapital<Post><Movement>), placed in the
 *     förvaltningsberättelse as K3 3.10 allows and the example does;
 *   - resultaträkning and balansräkning in the K3 forms' order and names
 *     (fisbn, fbs), K3's own posts included;
 *   - the kassaflödesanalys (fcf) when the report includes one;
 *   - the tagging status ArsredovisningEjTaggadInformation of the "race"
 *     taxonomy (se-misc-base), as both K3 examples carry it.
 * Every fact goes through the K3 registry: a concept outside the K3 risbs
 * and race forms fails generation instead of reaching Bolagsverket.
 */

import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { getEntryPoint } from '../taxonomy/entry-points'
import { getConcept, getRegistry, type TaxonomyRegistry } from '../taxonomy/registry'
import type { IxbrlArsredovisningInput, K3CashFlowInput, K3EquityInput } from '../types'
import { cashFlowRowPrinted, K3_CASH_FLOW_RESULT_LINES, k3ConceptAmounts } from '../k3-adapters'
import { flowFact, renderEquityTable, signedSek } from './equity-table'
import { FactWriter } from './ix'
import { assembleXhtml, fmtRange, registerContexts, type Ctx, type GeneratedIxbrl } from './layout'
import type { PrintPage } from './print-model'
import {
  emitAllmanInformation,
  renderCoverPage,
  renderFlerarsoversikt,
  renderNotes,
  renderResultatdisposition,
  renderSignatures,
} from './sections'
import {
  K3_BALANSRAKNING_EGET_KAPITAL_SKULDER,
  K3_BALANSRAKNING_TILLGANGAR,
  K3_RESULTATRAKNING,
  renderStatementRows,
  statementHead,
} from './statements'
import { carriesUntaggedInformation } from './tagging-status'
import { el, escapeText, paragraphs } from './xml'
import {
  KONTROLLBALANS_CONCEPT,
  KONTROLLBALANS_FIXED_SENTENCE,
  printsFixedKontrollbalansSentence,
} from '@/lib/bokslut/arsredovisning/k3-kontrollbalans'

/**
 * The equity specification where the report places it: in the
 * förvaltningsberättelse the year only; as a statement of its own both
 * years, the jämförelseår first (as the PDF prints it), its opening at the
 * balance date before the jämförelseår (`opening`, previousYearOpening).
 */
function renderEquity(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  input: IxbrlArsredovisningInput,
  equity: K3EquityInput,
  ctx: Ctx,
  opening: string | null,
  warnings: string[],
): string {
  const table = renderEquityTable(
    writer,
    registry,
    equity,
    equity.posts,
    { period: ctx.period0, opening: ctx.balans1, closing: ctx.balans0 },
    warnings,
  )
  // The user's comment under the year's table, as the K3 example
  // årsredovisning on taxonomier.se prints it (exempel 1).
  const current = table && equity.comment
    ? table + writer.textHtml('ForandringEgetKapitalKommentar', ctx.period0, paragraphs(equity.comment))
    : table
  if (equity.placement === 'management_report') {
    return current ? el('h3', {}, 'Förändringar i eget kapital') + current : ''
  }
  const parts: string[] = [el('h2', {}, 'Förändring av eget kapital (kr)')]
  if (equity.previous && ctx.period1 && ctx.balans1 && input.previousPeriod) {
    const previous = renderEquityTable(
      writer,
      registry,
      equity,
      equity.previous,
      { period: ctx.period1, opening, closing: ctx.balans1 },
      warnings,
    )
    if (previous) parts.push(el('h3', {}, escapeText(fmtRange(input.previousPeriod.start, input.previousPeriod.end))), previous)
  }
  if (current) parts.push(el('h3', {}, escapeText(fmtRange(input.period.start, input.period.end))), current)
  return parts.length > 1 ? parts.join('\n') : ''
}

/** The ISO date before `iso` (the balance date that precedes a year's start). */
function dayBefore(iso: string): string {
  const date = new Date(`${iso}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - 1)
  return date.toISOString().slice(0, 10)
}

/**
 * The context of the balance date before the jämförelseår: balans2, the
 * flerårsöversikt's third column, when that column is the year before the
 * jämförelseår or the table has none. When the column is an earlier year (a
 * year missing in between), balans2 keeps its date and the opening gets the
 * next free balans context.
 */
function previousYearOpening(writer: FactWriter, previousPeriod: { start: string }): string {
  const date = dayBefore(previousPeriod.start)
  let index = 2
  while (writer.hasContext(`balans${index}`) && writer.instantOf(`balans${index}`) !== date) index++
  const id = `balans${index}`
  if (!writer.hasContext(id)) writer.addInstantContext(id, date)
  return id
}

/** Kassaflödesanalys (indirekt metod), K3 chapter 7 layout, fcf concepts. */
function renderCashFlow(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  input: IxbrlArsredovisningInput,
  cashFlow: K3CashFlowInput,
  ctx: Ctx,
  opening: string | null,
): string {
  // The result lines repeat RR facts in the same contexts: they carry the
  // RR's figures, so the duplicates are value-identical (TA §2.7.3).
  // Preflight (ACC-K3-KFA-RESULT) refuses a statement whose own figure differs.
  const fromRr: Readonly<Record<string, keyof IxbrlArsredovisningInput['totals']>> = K3_CASH_FLOW_RESULT_LINES
  const head = statementHead(
    'Kassaflödesanalys (kr)',
    fmtRange(input.period.start, input.period.end),
    input.previousPeriod ? fmtRange(input.previousPeriod.start, input.previousPeriod.end) : '',
  )
  const rows: string[] = [head]
  const SECTION_TITLES: Record<string, string> = {
    lopande: 'Den löpande verksamheten',
    investering: 'Investeringsverksamheten',
    finansiering: 'Finansieringsverksamheten',
  }
  let lastSection = ''
  for (const row of cashFlow.rows) {
    const rrTotal = row.concept ? fromRr[row.concept] : undefined
    const current = rrTotal ? input.totals[rrTotal].current : row.current
    // A statement without a comparative year leaves the column empty, the
    // result line included.
    const previous = row.previous === null ? null : rrTotal ? input.totals[rrTotal].previous : row.previous
    if (!cashFlowRowPrinted({ alwaysShow: row.alwaysShow, current, previous })) continue
    if (row.section !== lastSection) {
      const title = SECTION_TITLES[row.section]
      if (title) rows.push(el('tr', { class: 'section' }, el('th', { colspan: '3' }, escapeText(title))))
      lastSection = row.section
    }
    const contexts =
      row.instant === 'start'
        ? { current: ctx.balans1, previous: opening }
        : row.instant === 'end'
          ? { current: ctx.balans0, previous: ctx.balans1 }
          : { current: ctx.period0, previous: ctx.period1 }
    const cell = (amount: number | null, contextRef: string | null): string => {
      if (amount === null) return ''
      if (row.concept && row.instant) {
        return contextRef && writer.hasContext(contextRef) ? writer.money(row.concept, contextRef, amount) : signedSek(amount)
      }
      const fact = row.concept ? flowFact(writer, registry, row.concept, contextRef, amount) : null
      return fact ?? signedSek(amount)
    }
    rows.push(
      el(
        'tr',
        { class: row.kind === 'line' ? null : row.kind === 'subtotal' ? 'subtotal' : 'total' },
        el('th', { scope: 'row', class: row.kind === 'line' ? 'indent' : null }, escapeText(row.label)) +
          el('td', { class: 'num' }, cell(current, contexts.current)) +
          el('td', { class: 'num' }, ctx.period1 ? cell(previous, contexts.previous) : ''),
      ),
    )
  }
  return el('h2', {}, 'Kassaflödesanalys') + el('table', {}, rows.join(''))
}

export function generateK3IxbrlDocument(input: IxbrlArsredovisningInput): GeneratedIxbrl {
  const entryPoint = getEntryPoint(input.entryPointId)
  if (entryPoint.regelverk !== 'K3') {
    throw new Error(`generateK3IxbrlDocument: entry point ${entryPoint.id} is not a K3 entry point`)
  }
  if (!input.k3) throw new Error('generateK3IxbrlDocument: the input carries no K3 part (k3)')
  const k3 = input.k3
  const registry = getRegistry(entryPoint.registryId)
  const orgNumber = formatOrgNumberDisplay(input.company.orgNumber)
  const writer = new FactWriter(entryPoint, registry, orgNumber)
  const warnings: string[] = [...input.warnings]

  const ctx = registerContexts(writer, input)
  // A separate equity statement shows the jämförelseår from its opening
  // balance, and the kassaflödesanalys its likvida medel at the jämförelseår's
  // start: the balance date before it.
  const equityFromOpening = k3.equity.placement === 'separate_statement' && Boolean(k3.equity.previous)
  const cashFlowFromOpening = Boolean(k3.cashFlow?.rows.some((row) => row.instant === 'start' && row.previous !== null))
  const opening =
    (equityFromOpening || cashFlowFromOpening) && input.previousPeriod ? previousYearOpening(writer, input.previousPeriod) : null
  const yearCtx = { current: ctx.period0, previous: ctx.period1 }
  const balCtx = { current: ctx.balans0, previous: ctx.balans1 }
  const { rr, br } = k3ConceptAmounts(input.rr, input.br)

  emitAllmanInformation(writer, input, { beloppsformat: false })

  const pages: Array<string | PrintPage> = []

  // ====== Titel + innehåll + fastställelseintyg ======
  pages.push(renderCoverPage(writer, input, orgNumber, { matEnhet: true }))

  // ====== Förvaltningsberättelse ======
  {
    const fb = input.forvaltningsberattelse
    const parts: string[] = [
      el('h2', {}, 'Förvaltningsberättelse'),
      // The heading the K3 PDF prints and the taxonomy's (VerksamhetenAbstract,
      // fdr), the text right below it, as in Bolagsverket's K3 examples 1 and 3.
      el('h3', {}, 'Verksamheten'),
      writer.textHtml('VerksamhetenArtInriktning', 'period0', paragraphs(fb.allmantOmVerksamheten)),
      el('h4', {}, 'Väsentliga händelser under räkenskapsåret'),
      writer.textHtml('ViktigaForhallandenVasentligaHandelser', 'period0', paragraphs(fb.vasentligaHandelser)),
    ]
    for (const item of k3.forvaltningsberattelse) {
      if (!item.text.trim()) continue
      const definition = item.concept ? getConcept(registry, item.concept) : null
      const taggable =
        definition !== null && definition.dataType === 'xbrli:stringItemType' && definition.periodType === 'duration'
      parts.push(
        el('h4', {}, escapeText(item.heading)),
        taggable ? writer.textHtml(item.concept!, 'period0', paragraphs(item.text)) : paragraphs(item.text),
      )
      if (item.concept && !taggable) {
        warnings.push(`Förvaltningsberättelsen: "${item.heading}" har inget K3-begrepp (${item.concept}) och lämnas otaggad.`)
      }
    }
    // Under the same condition as the K3 PDF (k3-kontrollbalans.ts): not
    // next to the matrix item that already tags the company's own text.
    if (printsFixedKontrollbalansSentence(fb.kontrollbalansrakningUpprattad === true, k3.forvaltningsberattelse)) {
      parts.push(
        el('h4', {}, 'Kontrollbalansräkning'),
        el('p', {}, writer.textPlain(KONTROLLBALANS_CONCEPT, 'period0', KONTROLLBALANS_FIXED_SENTENCE)),
      )
    }
    const flerars = renderFlerarsoversikt(writer, fb.flerarsoversikt, { tkr: fb.flerarsoversiktTkr })
    if (flerars) parts.push(flerars)
    if (k3.equity.placement === 'management_report') {
      const equity = renderEquity(writer, registry, input, k3.equity, ctx, opening, warnings)
      if (equity) parts.push(equity)
    }
    parts.push(...renderResultatdisposition(writer, fb.resultatdisposition))
    pages.push(parts.join('\n'))
  }

  // ====== Resultaträkning ======
  {
    const head = statementHead(
      'Resultaträkning (kr)',
      fmtRange(input.period.start, input.period.end),
      input.previousPeriod ? fmtRange(input.previousPeriod.start, input.previousPeriod.end) : '',
    )
    const rows = [head, ...renderStatementRows(writer, K3_RESULTATRAKNING, rr, input.totals, yearCtx)]
    pages.push(el('h2', {}, 'Resultaträkning') + el('table', {}, rows.filter(Boolean).join('')))
  }

  // ====== Balansräkning ======
  {
    const head = (title: string): string =>
      statementHead(title, input.period.end, input.previousPeriod ? input.previousPeriod.end : '')
    const assetRows = [
      head('Balansräkning: Tillgångar (kr)'),
      ...renderStatementRows(writer, K3_BALANSRAKNING_TILLGANGAR, br, input.totals, balCtx),
    ]
    const eqRows = [
      head('Balansräkning: Eget kapital och skulder (kr)'),
      ...renderStatementRows(writer, K3_BALANSRAKNING_EGET_KAPITAL_SKULDER, br, input.totals, balCtx),
    ]
    pages.push(
      el('h2', {}, 'Balansräkning') + el('table', {}, assetRows.filter(Boolean).join('')),
      el('h2', {}, 'Balansräkning') + el('table', {}, eqRows.filter(Boolean).join('')),
    )
  }

  // ====== Kassaflödesanalys ======
  if (k3.cashFlow) pages.push(renderCashFlow(writer, registry, input, k3.cashFlow, ctx, opening))

  // ====== Förändring av eget kapital, as a statement of its own ======
  if (k3.equity.placement === 'separate_statement') {
    const equity = renderEquity(writer, registry, input, k3.equity, ctx, opening, warnings)
    if (equity) pages.push(equity)
  }

  // ====== Noter ======
  pages.push(...renderNotes(writer, registry, input, ctx, warnings))

  // Whether the årsredovisning holds information left untagged
  // (tagging-status.ts), read off the pages as rendered: the title page and
  // the signatures are the form's own text, as in both K3 examples.
  writer.hiddenBoolean('ArsredovisningEjTaggadInformation', 'period0', carriesUntaggedInformation(pages.slice(1)))

  // ====== Underskrifter ======
  pages.push(renderSignatures(writer, registry, input))

  return { xhtml: assembleXhtml(input, entryPoint, writer, pages, orgNumber), warnings }
}
