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
 *
 * Every page after the title page is divided into pages that each fit a
 * sheet of Bolagsverket's PDF (print-model.ts), so every sheet has its page
 * header and every header counts the sheets: the förvaltningsberättelse, the
 * equity statement, the notes and the signatures between their pieces, a
 * long tagged text between its paragraphs with ix:continuation, and each
 * statement between its rows.
 */

import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { getEntryPoint } from '../taxonomy/entry-points'
import { getConcept, getRegistry, type TaxonomyRegistry } from '../taxonomy/registry'
import type { IxbrlArsredovisningInput, K3CashFlowInput, K3EquityInput } from '../types'
import { cashFlowRowPrinted, K3_CASH_FLOW_RESULT_LINES, k3ConceptAmounts } from '../k3-adapters'
import { equityOpeningContext, flowFact, renderEquityTable, signedSek } from './equity-table'
import { FactWriter } from './ix'
import { assembleXhtml, fmtRange, registerContexts, type Ctx, type GeneratedIxbrl } from './layout'
import { divideTable, paginate, printBlock, textBlocks, type PrintBlock, type PrintPage } from './print-model'
import {
  emitAllmanInformation,
  renderCoverPage,
  renderFlerarsoversikt,
  renderNotes,
  resultatdispositionTable,
  signatureParts,
} from './sections'
import {
  K3_BALANSRAKNING_EGET_KAPITAL_SKULDER,
  K3_BALANSRAKNING_TILLGANGAR,
  K3_RESULTATRAKNING,
  renderStatementRows,
  statementHead,
} from './statements'
import { carriesUntaggedInformation } from './tagging-status'
import { el, escapeText, paragraphList } from './xml'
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
 * As blocks of a page: a table with its heading, the comment's paragraphs.
 */
function renderEquity(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  input: IxbrlArsredovisningInput,
  equity: K3EquityInput,
  ctx: Ctx,
  opening: string | null,
  warnings: string[],
): PrintBlock[] {
  const table = renderEquityTable(
    writer,
    registry,
    equity,
    equity.posts,
    { period: ctx.period0, opening: equityOpeningContext(writer, input, equity), closing: ctx.balans0 },
    warnings,
  )
  // The user's comment under the year's table, as the K3 example
  // årsredovisning on taxonomier.se prints it (exempel 1): its first
  // paragraph stays with the table.
  const current = (before: string): PrintBlock[] =>
    equity.comment
      ? textBlocks(before + table, writer.continuedText('ForandringEgetKapitalKommentar', ctx.period0, equity.comment))
      : [printBlock(before + table)]
  if (equity.placement === 'management_report') {
    return table ? current(el('h3', {}, 'Förändringar i eget kapital')) : []
  }
  const blocks: PrintBlock[] = []
  let before = el('h2', {}, 'Förändring av eget kapital (kr)') + '\n'
  if (equity.previous && ctx.period1 && ctx.balans1 && input.previousPeriod) {
    const previous = renderEquityTable(
      writer,
      registry,
      equity,
      equity.previous,
      { period: ctx.period1, opening, closing: ctx.balans1 },
      warnings,
    )
    if (previous) {
      const range = fmtRange(input.previousPeriod.start, input.previousPeriod.end)
      blocks.push(printBlock(before + el('h3', {}, escapeText(range)) + '\n' + previous))
      before = ''
    }
  }
  if (table) blocks.push(...current(before + el('h3', {}, escapeText(fmtRange(input.period.start, input.period.end))) + '\n'))
  return blocks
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

/** Kassaflödesanalys (indirekt metod), K3 chapter 7 layout, fcf concepts; its pages. */
function renderCashFlow(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  input: IxbrlArsredovisningInput,
  cashFlow: K3CashFlowInput,
  ctx: Ctx,
  opening: string | null,
): PrintPage[] {
  // The result lines repeat RR facts in the same contexts: they carry the
  // RR's figures, so the duplicates are value-identical (TA §2.7.3).
  // Preflight (ACC-K3-KFA-RESULT) refuses a statement whose own figure differs.
  const fromRr: Readonly<Record<string, keyof IxbrlArsredovisningInput['totals']>> = K3_CASH_FLOW_RESULT_LINES
  const head = statementHead(
    'Kassaflödesanalys (kr)',
    fmtRange(input.period.start, input.period.end),
    input.previousPeriod ? fmtRange(input.previousPeriod.start, input.previousPeriod.end) : '',
  )
  const rows: string[] = []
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
    if (!cashFlowRowPrinted({ alwaysShow: row.alwaysShow, current, previous, detailRows: row.detailRows })) continue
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
    // A line under its parts is their sum, inside the section.
    const item = row.kind === 'line' || row.kind === 'detail'
    rows.push(
      el(
        'tr',
        { class: row.detailRows ? 'subtotal' : item ? null : row.kind === 'subtotal' ? 'subtotal' : 'total' },
        el('th', { scope: 'row', class: item ? 'indent' : null }, escapeText(row.label)) +
          el('td', { class: 'num' }, cell(current, contexts.current)) +
          el('td', { class: 'num' }, ctx.period1 ? cell(previous, contexts.previous) : ''),
      ),
    )
  }
  return divideTable(el('h2', {}, 'Kassaflödesanalys'), head, rows)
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
    // A text under its heading: the heading stays with its first paragraph.
    const tagged = (heading: string, concept: string, text: string): PrintBlock[] =>
      textBlocks(heading + '\n', writer.continuedText(concept, 'period0', text))
    const blocks: PrintBlock[] = [
      // The heading the K3 PDF prints and the taxonomy's (VerksamhetenAbstract,
      // fdr), the text right below it, as in Bolagsverket's K3 examples 1 and 3.
      ...tagged(
        el('h2', {}, 'Förvaltningsberättelse') + '\n' + el('h3', {}, 'Verksamheten'),
        'VerksamhetenArtInriktning',
        fb.allmantOmVerksamheten,
      ),
      ...tagged(
        el('h4', {}, 'Väsentliga händelser under räkenskapsåret'),
        'ViktigaForhallandenVasentligaHandelser',
        fb.vasentligaHandelser,
      ),
    ]
    for (const item of k3.forvaltningsberattelse) {
      if (!item.text.trim()) continue
      const definition = item.concept ? getConcept(registry, item.concept) : null
      const taggable =
        definition !== null && definition.dataType === 'xbrli:stringItemType' && definition.periodType === 'duration'
      const heading = el('h4', {}, escapeText(item.heading))
      if (taggable) {
        blocks.push(...tagged(heading, item.concept!, item.text))
      } else {
        const [first = '', ...rest] = paragraphList(item.text)
        blocks.push(printBlock(heading + '\n' + first), ...rest.map((paragraph) => printBlock(paragraph)))
      }
      if (item.concept && !taggable) {
        warnings.push(`Förvaltningsberättelsen: "${item.heading}" har inget K3-begrepp (${item.concept}) och lämnas otaggad.`)
      }
    }
    // Under the same condition as the K3 PDF (k3-kontrollbalans.ts): not
    // next to the matrix item that already tags the company's own text.
    if (printsFixedKontrollbalansSentence(fb.kontrollbalansrakningUpprattad === true, k3.forvaltningsberattelse)) {
      blocks.push(
        printBlock(
          el('h4', {}, 'Kontrollbalansräkning') +
            '\n' +
            el('p', {}, writer.textPlain(KONTROLLBALANS_CONCEPT, 'period0', KONTROLLBALANS_FIXED_SENTENCE)),
        ),
      )
    }
    const flerars = renderFlerarsoversikt(writer, fb.flerarsoversikt, {
      tkr: fb.flerarsoversiktTkr,
      periods: fb.flerarsPerioder,
    })
    if (flerars) blocks.push(printBlock(flerars))
    if (k3.equity.placement === 'management_report') {
      blocks.push(...renderEquity(writer, registry, input, k3.equity, ctx, opening, warnings))
    }
    // The resultatdisposition, the board's comment under its table.
    const disposition = resultatdispositionTable(writer, fb.resultatdisposition).join('\n')
    const kommentar = fb.resultatdisposition.kommentar ?? ''
    blocks.push(
      ...(kommentar.trim().length > 0
        ? textBlocks(disposition + '\n', writer.continuedText('DispositionerVinstForlustKommentar', 'balans0', kommentar))
        : [printBlock(disposition)]),
    )
    pages.push(...paginate(blocks))
  }

  // The statements' Not column (note-references.ts): absent on a version
  // locked before it existed, which prints the three columns it had.
  const notes = input.noteReferences

  // ====== Resultaträkning ======
  {
    const head = statementHead(
      'Resultaträkning (kr)',
      fmtRange(input.period.start, input.period.end),
      input.previousPeriod ? fmtRange(input.previousPeriod.start, input.previousPeriod.end) : '',
      { notes: Boolean(notes) },
    )
    const rows = renderStatementRows(writer, K3_RESULTATRAKNING, rr, input.totals, yearCtx, notes).filter(Boolean)
    pages.push(...divideTable(el('h2', {}, 'Resultaträkning'), head, rows))
  }

  // ====== Balansräkning ======
  {
    const head = (title: string): string =>
      statementHead(title, input.period.end, input.previousPeriod ? input.previousPeriod.end : '', {
        notes: Boolean(notes),
      })
    const assetRows = renderStatementRows(writer, K3_BALANSRAKNING_TILLGANGAR, br, input.totals, balCtx, notes)
    const eqRows = renderStatementRows(writer, K3_BALANSRAKNING_EGET_KAPITAL_SKULDER, br, input.totals, balCtx, notes)
    pages.push(
      ...divideTable(el('h2', {}, 'Balansräkning'), head('Balansräkning: Tillgångar (kr)'), assetRows.filter(Boolean)),
      ...divideTable(
        el('h2', {}, 'Balansräkning'),
        head('Balansräkning: Eget kapital och skulder (kr)'),
        eqRows.filter(Boolean),
      ),
    )
  }

  // ====== Kassaflödesanalys ======
  if (k3.cashFlow) pages.push(...renderCashFlow(writer, registry, input, k3.cashFlow, ctx, opening))

  // ====== Förändring av eget kapital, as a statement of its own ======
  if (k3.equity.placement === 'separate_statement') {
    pages.push(...paginate(renderEquity(writer, registry, input, k3.equity, ctx, opening, warnings)))
  }

  // ====== Noter ======
  pages.push(...renderNotes(writer, registry, input, ctx, warnings, { continueTexts: true }))

  // Whether the årsredovisning holds information left untagged
  // (tagging-status.ts), read off the pages as rendered: the title page and
  // the signatures are the form's own text, as in both K3 examples.
  writer.hiddenBoolean('ArsredovisningEjTaggadInformation', 'period0', carriesUntaggedInformation(pages.slice(1)))

  // ====== Underskrifter ======
  // The heading, ort and datering stay with the first signer; a signer is never divided.
  {
    const { opening: lead, signers, pateckning } = signatureParts(writer, registry, input)
    const [first = '', ...rest] = signers
    const blocks = [printBlock(lead + '\n' + first), ...rest.map((signer) => printBlock(signer))]
    if (pateckning) blocks.push(printBlock(pateckning))
    pages.push(...paginate(blocks))
  }

  return { xhtml: assembleXhtml(input, entryPoint, writer, pages, orgNumber), warnings }
}
