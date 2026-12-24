/**
 * Sections the K2 and K3 iXBRL documents share: the hidden allmän
 * information, the title page with the fastställelseintyg, the
 * flerårsöversikt, the resultatdisposition, the notes and the signatures.
 * The concepts are the same in both taxonomies (se-gen-base, se-cd-base and
 * se-bol-base 2021-10-31/2020-12-01); where one is not in a registry, the
 * caller says so (a missing concept fails generation in the FactWriter).
 */

import {
  FLERARSOVERSIKT_FIGURE_LABELS,
  flerarsoversiktFigures,
  type FlerarsoversiktFigure,
} from '@/lib/bokslut/arsredovisning/flerarsoversikt-table'
import { currentConceptTexts } from '@/lib/bokslut/arsredovisning/note-concept-texts'
import { fiscalYearName } from '@/lib/bookkeeping/suggest-fiscal-period'
import { roundOre } from '@/lib/money'
import { certificateRole } from '../certificate-role'
import { getConcept, type TaxonomyRegistry } from '../taxonomy/registry'
import type { FlerarsRow, IxbrlArsredovisningInput, Resultatdisposition } from '../types'
import type { FactWriter } from './ix'
import { periodColumnLabel, unbroken, type Ctx } from './layout'
import { renderDepreciationPrinciples } from './depreciation-principles'
import { renderFinancialAssetNote } from './financial-asset-note'
import { renderFixedAssetTables } from './fixed-asset-note'
import { renderConceptTexts, textConceptContext } from './note-concepts'
import { renderNoteFigures } from './note-figures'
import {
  paginate,
  printBlock,
  textBlocks,
  widestWordWidth,
  type PrintBlock,
  type PrintPage,
  type PrintText,
} from './print-model'
import { renderRevisorspateckning } from './revisorspateckning-section'
import { el, escapeText, formatSekAbs, paragraphList, paragraphs } from './xml'

/**
 * Hidden allmän-information facts (TA §2.15, §3.9.3): språk, land, valuta,
 * the beloppsformat vallista where the taxonomy has it (K2; K3 dropped
 * BeloppsformatList), who presents the report, and the räkenskapsår's days.
 */
export function emitAllmanInformation(
  writer: FactWriter,
  input: IxbrlArsredovisningInput,
  opts: { beloppsformat: boolean },
): void {
  writer.hiddenEnum('SprakHandlingUpprattadList', 'period0', 'se-mem-base:SprakSvenskaMember')
  writer.hiddenEnum('LandForetagetsSateList', 'period0', 'se-mem-base:LandSverigeMember')
  writer.hiddenEnum(
    'RedovisningsvalutaHandlingList',
    'period0',
    'se-mem-base:ValutaSvenskaKronorMember',
  )
  if (opts.beloppsformat) {
    writer.hiddenEnum('BeloppsformatList', 'period0', 'se-mem-base:BeloppsformatNormalformMember')
  }
  writer.hiddenEnum(
    'FinansiellRapportList',
    'period0',
    input.underskrifter.harVd
      ? 'se-mem-base:FinansiellRapportStyrelsenVerkstallandeDirektorenAvgerArsredovisningMember'
      : 'se-mem-base:FinansiellRapportStyrelsenAvgerArsredovisningMember',
  )
  writer.hiddenDate('RakenskapsarForstaDag', 'period0', input.period.start)
  writer.hiddenDate('RakenskapsarSistaDag', 'period0', input.period.end)
}

const AMOUNTS_SENTENCE = 'Om inte annat särskilt anges, redovisas alla belopp i hela kronor (sek).'

/**
 * Title page: company identity, the report's title and the fastställelseintyg.
 * `matEnhet` tags the amounts sentence with se-cd-base:MatEnhet, the K3
 * allmän-information concept for the unit amounts are stated in (official
 * K3 example 3, 2021); K2 has no such concept and leaves it untagged.
 */
export function renderCoverPage(
  writer: FactWriter,
  input: IxbrlArsredovisningInput,
  orgNumber: string,
  opts: { matEnhet?: boolean } = {},
): string {
  const fb = input.faststallelseintyg
  // A missing AGM date renders as a visible placeholder: never today's
  // date. Preflight 1103 blocks the submission path until the date exists.
  const arsstammaFact =
    fb.arsstammaDatum !== null
      ? unbroken(writer.date('Arsstamma', 'balans0', fb.arsstammaDatum))
      : escapeText('[datum för årsstämma saknas]')
  // The decision sentences are enumerations in the schema: the stämma
  // decides on a "vinstdisposition" when the free equity at its disposal is
  // positive and on the "behandling av ansamlad förlust" when it is negative.
  const dispositionObject =
    input.forvaltningsberattelse.resultatdisposition.summa < 0
      ? 'behandling av ansamlad förlust'
      : 'vinstdisposition'
  const dispositionFact =
    fb.resultatdispositionOutcome === 'proposal_approved'
      ? writer.textPlain(
          'ArsstammaResultatDispositionGodkannaStyrelsensForslag',
          'balans0',
          `Årsstämman beslöt att godkänna styrelsens förslag till ${dispositionObject}.`,
        )
      : fb.resultatdispositionOutcome === 'alternative_decision'
        ? writer.textPlain(
            'ArsstammaResultatDispositionInteGodkannaStyrelsensForslag',
            'balans0',
            `Årsstämman beslöt att inte godkänna styrelsens förslag till ${dispositionObject}.`,
          ) +
          '<br/>' +
          writer.textPlain(
            'ArsstammaResultatDispositionBeslutstext',
            'balans0',
            fb.resultatdispositionDecision ?? '[årsstämmans beslut saknas]',
          )
        : escapeText('[årsstämmans beslut om resultatdisposition saknas]')
  const fi = el(
    'div',
    { class: 'ar-cert', id: 'id-innehall-faststallelseintyg' },
    [
      el('h3', {}, 'Fastställelseintyg'),
      el(
        'p',
        {},
        writer.textHtml(
          'ArsstammaIntygande',
          'balans0',
          writer.textPlain(
            'FaststallelseResultatBalansrakning',
            'balans0',
            'Jag intygar att resultaträkningen och balansräkningen har fastställts på årsstämma',
          ) +
            ' ' +
            arsstammaFact +
            // The space keeps the two sentences apart in the XBRL value,
            // which drops the <br/> (the official example reads "… 2017-03-21.
            // Årsstämman beslöt …").
            '. <br/>' +
            dispositionFact,
          { continuedAt: 'intygande_forts' },
        ),
      ),
      // The space inside ix:continuation keeps the sentences separated in
      // the transformed XBRL value (same trick as the official example).
      el(
        'p',
        {},
        el(
          'ix:continuation',
          { id: 'intygande_forts' },
          ' ' +
            writer.textPlain(
              'IntygandeOriginalInnehall',
              'balans0',
              'Jag intygar att innehållet i dessa elektroniska handlingar överensstämmer med originalen och att originalen undertecknats av samtliga personer som enligt lag ska underteckna dessa.',
            ),
        ),
      ),
      el(
        'p',
        {},
        `<strong>${writer.textPlain(
          'UnderskriftFaststallelseintygElektroniskt',
          'balans0',
          'Elektroniskt underskriven av',
        )}:</strong><br/>` +
          writer.textPlain(
            'UnderskriftFaststallelseintygForetradareTilltalsnamn',
            'period0',
            fb.signerFirstName,
          ) +
          ' ' +
          writer.textPlain(
            'UnderskriftFaststallelseintygForetradareEfternamn',
            'period0',
            fb.signerLastName,
          ) +
          ', ' +
          writer.textPlain(
            'UnderskriftFaststallelseintygForetradareForetradarroll',
            'period0',
            certificateRole(fb.signerRole),
          ) +
          '<br/>' +
          writer.date('UnderskriftFastallelseintygDatum', 'balans0', fb.genereratDatum, {
            id: 'ID_DATUM_UNDERTECKNANDE_FASTSTALLELSEINTYG',
          }),
      ),
    ].join('\n'),
  )

  // Säte as on the PDF's cover ("Säte: X"), tagged: all of Allmän
  // information MUST be tagged (TA §2.9.2).
  const sate = input.company.registeredOffice?.trim()
  return [
    el(
      'p',
      {},
      writer.textPlain('ForetagetsNamn', 'period0', input.company.name) +
        '<br/><abbr>Org.nr</abbr> ' +
        writer.textPlain('Organisationsnummer', 'period0', orgNumber) +
        (sate ? '<br/>Säte: ' + writer.textPlain('ForetagetsSate', 'period0', sate) : ''),
    ),
    el(
      'h1',
      {},
      `Årsredovisning för räkenskapsåret ${unbroken(escapeText(input.period.start))} till ${unbroken(escapeText(input.period.end))}`,
    ),
    el(
      'p',
      {},
      input.underskrifter.harVd
        ? 'Styrelsen och verkställande direktören avger följande årsredovisning.'
        : 'Styrelsen avger följande årsredovisning.',
    ),
    // Comparatives sit in their own column, never in parentheses, so
    // the example's "Uppgifter inom parentes avser föregående år" would
    // describe a layout this document does not have.
    el(
      'p',
      {},
      opts.matEnhet
        ? writer.textPlain('MatEnhet', 'period0', AMOUNTS_SENTENCE)
        : AMOUNTS_SENTENCE,
    ),
    fi,
  ].join('\n')
}

/**
 * Flerårsöversikt: one row per key figure, in the order and under the
 * headings of flerarsoversiktFigures (flerarsoversikt-table.ts, which lays
 * out the PDFs' table too), and one column per year, newest first: rows[n]
 * is tagged in period<n> and balans<n>. Whole kronor by default, which keeps
 * the facts it repeats from the resultaträkning identical to them. With
 * `tkr` (the year's choice) nettoomsättning and resultat efter finansiella
 * poster are stated in thousands of kronor at scale 3 (TA §2.10.3), as in
 * Bolagsverket's K2 example 1: the same concept may appear at another scale
 * when the values correspond (TA §2.7.3), and a tkr figure rounded from the
 * whole-krona one always does. The unit is said in the table's heading, as
 * for kronor; the rows keep the taxonomy's own labels (TA §2.20). Soliditet
 * is a percentage either way. A K3 document's rows carry balansomslutning,
 * tagged Tillgangar at each balance sheet date under the K3 element list's
 * row heading (rev 2026-08-31, sheet Förvaltningsberättelse, row 59), in
 * the place both K3 examples give it; K2's rows do not. Empty when there
 * are no rows.
 *
 * A column is headed by the year's name (yearHeading; "Räkenskapsår
 * 2025/2026" for a broken year), which may wrap between its words
 * (`table.ar-flerars th.num` in layout.ts): on one line, four such headings
 * run past the right margin of an A4 sheet in Bolagsverket's PDF. The
 * figures never wrap. `periods` are the years' dates, aligned with `rows`.
 */
export function renderFlerarsoversikt(
  writer: FactWriter,
  rows: FlerarsRow[],
  opts: { tkr?: boolean; periods: ReadonlyArray<{ start: string; end: string }> },
): string {
  if (rows.length === 0) return ''
  const tkr = opts.tkr === true
  const amount = (concept: string, ctxId: string, value: number): string =>
    tkr ? writer.moneyThousands(concept, ctxId, value) : writer.money(concept, ctxId, value)
  const header = el(
    'tr',
    {},
    el('th', {}, tkr ? 'Flerårsöversikt (tkr)' : 'Flerårsöversikt (kr)') +
      rows
        .map((row, index) => el('th', { class: 'num' }, escapeText(yearHeading(row.year, opts.periods[index]))))
        .join(''),
  )
  const factCtx = (index: number, kind: 'period' | 'balans'): string | null => {
    const id = `${kind}${index}`
    return writer.hasContext(id) ? id : null
  }
  const fact = (figure: FlerarsoversiktFigure, row: FlerarsRow, ctxId: string): string => {
    switch (figure) {
      case 'net_revenue':
        return amount('Nettoomsattning', ctxId, row.nettoomsattning)
      case 'result_after_financial':
        return amount('ResultatEfterFinansiellaPoster', ctxId, row.resultatEfterFinansiellaPoster)
      case 'balance_sheet_total':
        return row.balansomslutning === undefined ? '' : amount('Tillgangar', ctxId, row.balansomslutning)
      case 'soliditet':
        return row.soliditetPct === null ? '' : writer.percent('Soliditet', ctxId, row.soliditetPct)
    }
  }
  const rowFor = (figure: FlerarsoversiktFigure): string =>
    el(
      'tr',
      {},
      el('th', {}, escapeText(FLERARSOVERSIKT_FIGURE_LABELS[figure])) +
        rows
          .map((row, index) => {
            const ctxId = factCtx(index, FIGURE_CONTEXT[figure])
            return el('td', { class: 'num' }, ctxId ? fact(figure, row, ctxId) : '')
          })
          .join(''),
    )
  const figures = flerarsoversiktFigures(rows.some((row) => row.balansomslutning !== undefined))
  return el('table', { class: 'ar-flerars' }, header + figures.map(rowFor).join(''))
}

/**
 * The widest a word of a year's name may print in its flerårsöversikt
 * column heading, in points as the print model counts it (bold, the cells'
 * type). Four columns of words this wide beside the K3 row headings, the
 * widest, leave 75 pt (100 px) of the A4 line free; "Räkenskapsår", the
 * widest word of the product's own names (fiscalYearName), is 70 pt.
 */
const YEAR_HEADING_WORD_LIMIT = 72

/**
 * A year's column heading in the flerårsöversikt: its name, unless the name
 * holds a word wider than YEAR_HEADING_WORD_LIMIT. A name is whatever the
 * year was named (such as "20221101-20231031") and a word is not divided, so
 * such a word would push the columns past the margin; that year is headed
 * by the product's own name for its dates instead, which fits. A year
 * without dates keeps its name.
 */
export function yearHeading(name: string, period: { start: string; end: string } | undefined): string {
  if (period === undefined || widestWordWidth(name) <= YEAR_HEADING_WORD_LIMIT) return name
  return fiscalYearName(period.start, period.end)
}

/** Where a flerårsöversikt figure is tagged: a result over the year (period<n>), a balance at its end (balans<n>). */
const FIGURE_CONTEXT: Readonly<Record<FlerarsoversiktFigure, 'period' | 'balans'>> = {
  net_revenue: 'period',
  result_after_financial: 'period',
  balance_sheet_total: 'balans',
  soliditet: 'balans',
}

/**
 * Resultatdisposition. BalanseratResultat/AretsResultatEgetKapital/
 * Overkursfond are repeated from the BR in the same balans0 context, so the
 * values MUST be byte-identical (TA §2.7.3): fri överkursfond gets its own
 * row tagged with its own concept instead of being folded into balanserat
 * resultat. The heading, the table and the board's comment.
 */
export function renderResultatdisposition(writer: FactWriter, rd: Resultatdisposition): string[] {
  const parts = resultatdispositionTable(writer, rd)
  if (rd.kommentar && rd.kommentar.trim().length > 0) {
    parts.push(
      writer.textHtml('DispositionerVinstForlustKommentar', 'balans0', paragraphs(rd.kommentar)),
    )
  }
  return parts
}

/** The resultatdisposition's heading and table, without the comment (renderResultatdisposition). */
export function resultatdispositionTable(writer: FactWriter, rd: Resultatdisposition): string[] {
  const rdRows: string[] = [
    el(
      'tr',
      {},
      el('th', {}, 'Till årsstämmans förfogande står följande medel (kr)') +
        el('th', { class: 'num' }, ''),
    ),
  ]
  if (rd.overkursfond !== 0) {
    rdRows.push(
      el(
        'tr',
        {},
        el('th', {}, 'Överkursfond') +
          el('td', { class: 'num' }, writer.money('Overkursfond', 'balans0', rd.overkursfond)),
      ),
    )
  }
  rdRows.push(
    el(
      'tr',
      {},
      el('th', {}, 'Balanserat resultat') +
        el('td', { class: 'num' }, writer.money('BalanseratResultat', 'balans0', rd.balanseratResultat)),
    ),
    el(
      'tr',
      {},
      el('th', {}, 'Årets resultat') +
        el('td', { class: 'num' }, writer.money('AretsResultatEgetKapital', 'balans0', rd.aretsResultat)),
    ),
    el(
      'tr',
      { class: 'subtotal' },
      el('th', {}, 'Summa') +
        el('td', { class: 'num' }, writer.money('FrittEgetKapital', 'balans0', rd.summa)),
    ),
    el(
      'tr',
      {},
      el('th', {}, 'Styrelsen föreslår att medlen disponeras så att') +
        el('th', { class: 'num' }, ''),
    ),
  )
  if (rd.utdelning !== 0) {
    rdRows.push(
      el(
        'tr',
        {},
        el('th', {}, 'till aktieägarna utdelas') +
          el(
            'td',
            { class: 'num' },
            writer.money('ForslagDispositionUtdelning', 'balans0', rd.utdelning),
          ),
      ),
    )
  }
  rdRows.push(
    el(
      'tr',
      {},
      el('th', {}, 'i ny räkning balanseras') +
        el(
          'td',
          { class: 'num' },
          writer.money('ForslagDispositionBalanserasINyRakning', 'balans0', rd.balanserasINyRakning),
        ),
    ),
    el(
      'tr',
      { class: 'subtotal' },
      el('th', {}, 'Summa') +
        el('td', { class: 'num' }, writer.money('ForslagDisposition', 'balans0', rd.summa)),
    ),
  )
  return [el('h3', {}, 'Resultatdisposition'), el('table', {}, rdRows.join(''))]
}

/**
 * Notes. Only the facts the taxonomy defines are tagged (principles,
 * medelantal anställda, the ÅRL 5 kap. disclosures, aktiekapital, the K2
 * anläggningstillgångar tables, a K3 note's own concepts); every other note body is rendered untagged. A concept the registry does not
 * hold leaves its note untagged instead of failing the document.
 *
 * The notes are as long as the company makes them, so they are divided into
 * pages that each fit a sheet (print-model.ts). A note's heading stays with
 * the first piece of its body, and the section's heading with the first
 * note; a note is divided only between pieces that stand on their own: the
 * tables of two balance sheet posts, two paragraphs of an untagged text. A
 * tagged text is one fact and one piece, however long; with `continueTexts`
 * (the K3 document) a tagged text of paragraphs is divided between them too,
 * and goes on in a continuation on the next page (print-model.ts).
 */
export function renderNotes(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  input: IxbrlArsredovisningInput,
  ctx: Ctx,
  warnings: string[],
  opts: { continueTexts?: boolean } = {},
): PrintPage[] {
  const has = (concept: string) => getConcept(registry, concept) !== null
  // A tagged text of paragraphs: one piece, or one the page model may divide.
  const taggedText = (concept: string, context: string, body: string): string | PrintText =>
    opts.continueTexts ? writer.continuedText(concept, context, body) : writer.textHtml(concept, context, paragraphs(body))
  const blocksOf = (before: string, part: string | PrintText): PrintBlock[] =>
    typeof part === 'string' ? [printBlock(before + part)] : textBlocks(before, part)
  const blocks: PrintBlock[] = []
  let sectionHeading = el('h2', {}, 'Noter') + '\n'
  for (const note of input.noter) {
    const heading = el(
      'h3',
      { id: `not-${note.number}` },
      `Not ${note.number} ${escapeText(note.title)}`,
    )
    // The pieces of the note's body, each printed on one sheet.
    const parts: Array<string | PrintText> = []
    const isPrinciples = /redovisnings.*principer/i.test(note.title)
    const isMedelantal = /medelantal.*anst/i.test(note.title)
    const isLongTermDebt = /långfristiga skulder/i.test(note.title)
    const isSecurities = /ställda säkerheter/i.test(note.title)
    const isContingencies = /eventualförpliktelser/i.test(note.title)
    const isParentCompany = /koncernförhållanden/i.test(note.title)
    const isManagementLoans = /^lån till ledande befattningshavare$/i.test(note.title.trim())
    const isAktiekapital = /^aktiekapital$/i.test(note.title.trim())
    const aktiekapitalNot = input.disclosures.aktiekapitalNot ?? null
    // K3: the concepts the note carries (note-concepts.ts); a K2 note has none.
    const conceptTexts = currentConceptTexts(note)
    const conceptContext = note.concept ? textConceptContext(registry, note.concept) : null
    if (note.figures) {
      // K3: a note of figures, each row and the comment tagged with its
      // concept (note-figures.ts); the body is the same as text.
      parts.push(...renderNoteFigures(writer, registry, input, note.title, note.figures, warnings, opts))
    } else if (note.fixedAssets && note.fixedAssets.length > 0) {
      // The K2 note on anläggningstillgångar: tagged tables per balance
      // sheet post instead of the text body (fixed-asset-note.ts).
      parts.push(...renderFixedAssetTables(writer, registry, input, note.fixedAssets, warnings))
    } else if (note.depreciationPrinciples && note.depreciationPrinciples.length > 0) {
      // The K2 note on avskrivningar: each row a tuple of its post's table
      // of avskrivningsprinciper (depreciation-principles.ts).
      parts.push(...renderDepreciationPrinciples(writer, registry, note.body, note.depreciationPrinciples))
    } else if (note.financialPosts && note.financialPosts.length > 0) {
      // Text, with each post's redovisat värde tagged (financial-asset-note.ts).
      parts.push(...renderFinancialAssetNote(writer, registry, input, { body: note.body, posts: note.financialPosts }, warnings))
    } else if (conceptTexts) {
      // K3 note 1: each principle a fact of its own concept.
      parts.push(...renderConceptTexts(writer, registry, conceptTexts, opts))
    } else if (note.concept && conceptContext) {
      // K3: a note of the disclosure matrix, tagged with the matrix's concept.
      parts.push(taggedText(note.concept, conceptContext, note.body))
    } else if (isAktiekapital && aktiekapitalNot) {
      // Same sentence as the PDF note (build-data.ts), with the registered
      // amount tagged: it repeats the BR fact Aktiekapital@balans0, and
      // repeated data MUST be tagged everywhere it appears (TA §2.7.2) with
      // an identical value (TA §2.7.3). When the books disagree with the
      // registered amount the note stays untagged and the user is told.
      const { aktiekapital, antalAktier } = aktiekapitalNot
      const brAktiekapital = input.br['Aktiekapital']?.current ?? null
      const amount =
        brAktiekapital === aktiekapital
          ? writer.money('Aktiekapital', 'balans0', aktiekapital)
          : escapeText(formatSekAbs(aktiekapital))
      if (brAktiekapital !== aktiekapital) {
        warnings.push(
          `Aktiekapitalet i noten (${aktiekapital} kr) skiljer sig från aktiekapitalet i balansräkningen (${brAktiekapital ?? 0} kr): stäm av konto 2081 mot registrerat aktiekapital innan inlämning.`,
        )
      }
      parts.push(
        el(
          'p',
          {},
          `Aktiekapital: ${amount} kr. Antal aktier: ${escapeText(
            antalAktier.toLocaleString('sv-SE'),
          )}. Kvotvärde per aktie: ${escapeText(
            roundOre(aktiekapital / antalAktier).toLocaleString('sv-SE'),
          )} kr.`,
        ),
      )
    } else if (isPrinciples && has('RedovisningsVarderingsprinciper')) {
      parts.push(taggedText('RedovisningsVarderingsprinciper', 'period0', note.body))
    } else if (isMedelantal) {
      // Render the FTE figure as tagged facts (TA §2.14) for both years; one
      // that is not known is an empty cell, never a 0.
      const medel = input.medelantalAnstallda
      parts.push(
        el(
          'table',
          {},
          el(
            'tr',
            {},
            el('th', {}, '') +
              el('th', { class: 'num' }, escapeText(periodColumnLabel(input.period))) +
              el(
                'th',
                { class: 'num' },
                input.previousPeriod ? escapeText(periodColumnLabel(input.previousPeriod)) : '',
              ),
          ) +
            el(
              'tr',
              {},
              el('th', {}, 'Medelantal anställda') +
                el(
                  'td',
                  { class: 'num' },
                  medel.current !== null
                    ? writer.antalAnstallda('MedelantaletAnstallda', 'period0', medel.current)
                    : '',
                ) +
                el(
                  'td',
                  { class: 'num' },
                  ctx.period1 && medel.previous !== null
                    ? writer.antalAnstallda('MedelantaletAnstallda', ctx.period1, medel.previous)
                    : '',
                ),
            ),
        ),
      )
    } else if (isLongTermDebt && has('LangfristigaSkulderForfallerSenare5Ar')) {
      // The tagged amount stays with the last paragraph of the note's text.
      const text = paragraphList(note.body)
      parts.push(
        ...text.slice(0, -1),
        (text[text.length - 1] ?? '') +
          el(
            'p',
            { class: 'note-fact' },
            'Belopp som förfaller senare än fem år efter balansdagen: ' +
              writer.money(
                'LangfristigaSkulderForfallerSenare5Ar',
                'balans0',
                input.disclosures.longTermDebtOverFiveYears,
              ) +
              ' kr.',
          ),
      )
    } else if (isSecurities && has('NotStalldaSakerheter')) {
      parts.push(
        writer.textPlain(
          'NotStalldaSakerheter',
          'balans0',
          input.disclosures.securitiesPledged,
        ),
      )
    } else if (isContingencies && has('NotEventualforpliktelser')) {
      parts.push(
        writer.textPlain(
          'NotEventualforpliktelser',
          'balans0',
          input.disclosures.contingentLiabilities,
        ),
      )
    } else if (isParentCompany && input.disclosures.parentCompany && has('NotUpplysningModerforetag')) {
      parts.push(
        writer.textPlain('NotUpplysningModerforetag', 'period0', input.disclosures.parentCompany),
      )
    } else if (isManagementLoans && has('NotLanSakerheterAtagandenFormanLedandeBefattningshavare')) {
      // ÅRL 5 kap. 18 §: the note is the company's own text, one fact
      // that keeps its paragraphs.
      parts.push(taggedText('NotLanSakerheterAtagandenFormanLedandeBefattningshavare', 'period0', note.body))
    } else {
      parts.push(...paragraphList(note.body))
    }
    const [first = '', ...rest] = parts
    blocks.push(...blocksOf(sectionHeading + heading + '\n', first))
    sectionHeading = ''
    for (const part of rest) blocks.push(...blocksOf('', part))
  }
  if (sectionHeading) blocks.push(printBlock(el('h2', {}, 'Noter')))
  return paginate(blocks)
}

/**
 * Underskrifter: ort and datering, one UnderskriftArsredovisningForetradareTuple
 * per board signer with their own date (TA §2.9.1), then the revisor's
 * påteckning.
 */
export function renderSignatures(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  input: IxbrlArsredovisningInput,
): string {
  const { opening, signers, pateckning } = signatureParts(writer, registry, input)
  return [opening, signers.join('\n'), ...(pateckning ? [pateckning] : [])].join('\n')
}

/**
 * The signature page in its parts: the heading, ort and datering and the
 * declarations of the signers' tuples; one div per signer; the revisor's
 * påteckning ('' without one). renderSignatures puts them together.
 */
export function signatureParts(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  input: IxbrlArsredovisningInput,
): { opening: string; signers: string[]; pateckning: string } {
  const u = input.underskrifter
  const parts: string[] = [el('h2', {}, 'Underskrifter')]
  const ortFact = getConcept(registry, 'UndertecknandeArsredovisningOrt')
    ? writer.textPlain('UndertecknandeArsredovisningOrt', 'period0', u.ort)
    : escapeText(u.ort)
  // Datering av årsredovisning is reinstated for fiscal years beginning
  // 2024-07-01 or later (element-list note on UndertecknandeArsredovisningDatum);
  // TA §2.9.3 forbade it for earlier years.
  const tagDatering = u.dateringsdatum !== null && input.period.start >= '2024-07-01'
  parts.push(
    el(
      'p',
      {},
      ortFact + (tagDatering && u.dateringsdatum
        ? ' den ' + writer.date('UndertecknandeArsredovisningDatum', 'period0', u.dateringsdatum)
        : ''),
    ),
  )
  const tupleMembers = registry.tuples['UnderskriftArsredovisningForetradareTuple']?.members ?? []
  const orderOf = (member: string): string => {
    const index = tupleMembers.findIndex((m) => m.name === member)
    return `${(index === -1 ? 0 : index) + 1}.0`
  }
  const tupleDecls: string[] = []
  const signerDivs: string[] = []
  input.underskrifter.signers.forEach((signer) => {
    const tupleId = writer.declareTupleId('UnderskriftArsredovisningForetradareTuple')
    tupleDecls.push(writer.tupleDeclaration('UnderskriftArsredovisningForetradareTuple', tupleId))
    const fullName = `${signer.firstName} ${signer.lastName}`.trim()
    const inner: string[] = [
      el('span', { class: 'sig' }, escapeText(fullName)),
      '<br/>',
      writer.textPlain('UnderskriftHandlingTilltalsnamn', 'period0', signer.firstName, {
        tupleRef: tupleId,
        order: orderOf('UnderskriftHandlingTilltalsnamn'),
      }),
      ' ',
      writer.textPlain('UnderskriftHandlingEfternamn', 'period0', signer.lastName, {
        tupleRef: tupleId,
        order: orderOf('UnderskriftHandlingEfternamn'),
      }),
    ]
    if (signer.role) {
      inner.push(
        '<br/>',
        writer.textPlain('UnderskriftHandlingRoll', 'period0', signer.role, {
          tupleRef: tupleId,
          order: orderOf('UnderskriftHandlingRoll'),
        }),
      )
    }
    // Per-signer date: mandatory for FY ending 2021-12-31+ (TA §2.9.1,
    // kontrollera 1107/1214). An unsigned request has signedDate null: the
    // fact is omitted (never fabricated) and preflight 1214 blocks filing.
    if (signer.signedDate !== null) {
      inner.push(
        '<br/>',
        writer.date('UndertecknandeDatum', 'period0', signer.signedDate, {
          tupleRef: tupleId,
          order: orderOf('UndertecknandeDatum'),
        }),
      )
    }
    signerDivs.push(el('div', { class: 'ar-sign-name' }, inner.join('')))
  })
  parts.push(tupleDecls.join('\n'))
  // The revisor's hänvisning to the revisionsberättelse (ABL 9 kap. 28 §).
  const pateckning = renderRevisorspateckning(writer, registry, input.revisorspateckning, 'period0')
  return { opening: parts.join('\n'), signers: signerDivs, pateckning }
}
