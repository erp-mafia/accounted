/**
 * The specification of changes in equity as a table: one column per equity
 * post with anything in it plus the total, one row per kind of movement,
 * every figure tagged with the taxonomy's ForandringEgetKapital<Post><Movement>
 * concept where it has one. Shared by the K3 document (fscie concepts, K3
 * 6.3) and the K2 document (se-gen-base, the same names): the registry of
 * the document decides which concepts exist, and a figure without a concept,
 * or one that moves the other way than its concept says (on a K3 table also
 * a decrease in a cell K3's matrix takes increases only in, k3MatrixRefuses),
 * prints untagged with a warning. A K3 table prints the year's opening
 * adjustments first, under Justering av ingående balans, and tags the
 * Justerad ingående balans that follows (K3_OPENING_ADJUSTMENT_KINDS).
 */
import {
  K3_OPENING_ADJUSTMENT_ROWS,
  adjustedOpeningBalance,
  equityBalanceLabel,
  equityOpeningAdjustmentKinds,
  k3MatrixRefuses,
} from '@/lib/bokslut/arsredovisning/equity-kinds'
import { getConcept, type TaxonomyRegistry } from '../taxonomy/registry'
import type { IxbrlArsredovisningInput, K3EquityInput } from '../types'
import type { FactWriter } from './ix'
import { openingBalanceContext } from './layout'
import { el, escapeText, formatSekAbs } from './xml'

/** How the movement concepts name each equity post (ForandringEgetKapital<Post><Movement>). */
const FSCIE_POST_KEY: Record<string, string> = {
  Aktiekapital: 'Aktiekapital',
  EjRegistreratAktiekapital: 'EjRegistreratAktiekapital',
  OverkursfondBunden: 'BundenOverkursfond',
  Uppskrivningsfond: 'Uppskrivningsfond',
  Reservfond: 'Reservfond',
  Kapitalandelsfond: 'Kapitalandelsfond',
  FondUtvecklingsutgifter: 'FondUtvecklingsutgifter',
  Overkursfond: 'Overkursfond',
  FondVerkligtVarde: 'FondVerkligtVarde',
  BalanseratResultat: 'BalanseratResultat',
  AretsResultatEgetKapital: 'AretsResultat',
}

/**
 * Movement kind (the equity specification's keys) → the fscie movement
 * suffix. Kinds without one (an omföring, other direct-to-equity items, an
 * unclassified change) have no single concept in the taxonomy and stay
 * untagged, with a warning.
 */
const FSCIE_MOVEMENT: Record<string, string> = {
  arets_resultat: 'AretsResultat',
  resultatdisposition: 'BalanserasNyRakning',
  utdelning: 'Utdelning',
  aktieagartillskott: 'ErhallnaAktieagartillskott',
  aterbetalt_tillskott: 'AterbetalningAktieagartillskott',
  nyemission: 'Nyemission',
  fondemission: 'Fondemission',
  rattelse_av_fel: 'EffektRattelseFel',
  andrad_redovisningsprincip: 'EffektByteRedovisningsprincip',
  uppskrivning: 'UppskrivningAnlaggningstillgang',
  verkligt_varde: 'VarderingVerkligtVarde',
}

/**
 * K3 only (an input with rowLabels 'k3'; the K2 document's never has it):
 * the rows K3's eget kapital matrix (forandring-eget-kapital-k3-k3k-20211031
 * -ab, sheet K3 ÅR) has of its own, which the K3 specification splits out of
 * omföringar and övriga förändringar (K3_ONLY_KINDS). The K2 taxonomy has
 * some of these concepts too, but a K2 specification never has the kinds.
 */
const K3_FSCIE_MOVEMENT: Record<string, string> = {
  forandring_reservfond: 'ForandringReservfond',
  tackning_forlust: 'TackningForlust',
  aktivering_utvecklingsutgifter: 'AktiveringUtvecklingsutgifter',
  upplosning_fond_utvecklingsutgifter: 'UpplosningFondUtvecklingsutgifter',
  // Rows 16, 18 and 25 of the matrix, each cell its own concept rather than
  // an omföring left untagged (TA v1.8 §2.3.2: the most detailed tag MÅSTE
  // be used). The taxonomy spells the row "Overskursfond" in the names of
  // the bunden överkursfond and balanserat resultat cells of Minskning av
  // bunden överkursfond; the total of that row and the Aktiekapital cell of
  // Minskning av aktiekapital are named outside the pattern
  // (K3_IRREGULAR_CONCEPTS).
  minskning_aktiekapital: 'MinskningAktiekapital',
  minskning_bunden_overkursfond: 'MinskningBundenOverskursfond',
  upplosning_uppskrivningsfond: 'UpplosningUppskrivningsfond',
}

/**
 * K3 movement concepts the taxonomy names outside the <Post><Movement>
 * pattern, by post key (Totalt for the total column): the matrix's Årets
 * resultat cell of Förändring av reservfond, every cell of Skatteeffekt,
 * the Aktiekapital cell of Minskning av aktiekapital ("Minskning av
 * aktiekapital vid överföring till fritt eget kapital eller återbetalning
 * till aktieägarna") and the total of Minskning av bunden överkursfond
 * (k3-ab-arsredovisning-2021-10-31 rev 2026-08-31, Förändringar i eget
 * kapital).
 */
const K3_IRREGULAR_CONCEPTS: Record<string, Record<string, string>> = {
  forandring_reservfond: { AretsResultat: 'ForandringEgetKapitalAretsResultatReservfond' },
  minskning_aktiekapital: { Aktiekapital: 'ForandringEgetKapitalAktiekapitalOverforingFrittEgetKapitalAterbetalningAktieagare' },
  minskning_bunden_overkursfond: { Totalt: 'ForandringEgetKapitalTotaltMinskningBundenOverkursfond' },
  skatteeffekt: {
    BundenOverkursfond: 'ForandringEgetKapitalBundenOverkursfondSkatteeffekt',
    Uppskrivningsfond: 'ForandringEgetKapitalUppskrivningsfondSkatteeffektUppskrivningsfond',
    Overkursfond: 'ForandringEgetKapitalOverkursfondSkatteeffekterEmissionsutgifter',
    FondVerkligtVarde: 'ForandringEgetKapitalFondVerkligtVardeSkatteffekterVarderingVerkligtVarde',
    BalanseratResultat: 'ForandringEgetKapitalBalanseratResultatSkatteeffekter',
    Totalt: 'ForandringEgetKapitalTotaltSkatteeffekt',
  },
}

/**
 * A flow fact oriented by its concept's label: "Minskning av …" concepts
 * (utdelning, betald skatt, investeringar) count a decrease as positive and
 * print with a presentational minus; every other concept ("Ökning
 * (minskning) …", "Ökning av …", "Positiv (negativ) …") carries the signed
 * amount, a negative one with sign="-". `amount` is the signed effect (an
 * increase of equity or of cash is > 0). Null when the registry has no such
 * concept or the context is not declared.
 */
export function flowFact(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  concept: string,
  contextRef: string | null,
  amount: number,
): string | null {
  const definition = getConcept(registry, concept)
  if (!definition || contextRef === null || !writer.hasContext(contextRef)) return null
  const decrease = /^minskning/i.test(definition.label)
  // A zero prints as 0 whatever the orientation, never as "−0".
  return writer.money(concept, contextRef, decrease ? -amount : amount, { displayMinus: decrease && amount !== 0 })
}

export const signedSek = (value: number): string => escapeText(`${value < 0 ? '−' : ''}${formatSekAbs(value)}`)

/**
 * Whether a movement concept describes a change of this sign. Its standard
 * label says which way the post moves: "Minskning av ..." a decrease,
 * "Ökning av ..." an increase, "Ökning (minskning) av ..." either, and
 * "Förändring inom eget kapital ..." (the total of a transfer between
 * posts) no change of the total at all. A change the other way is not the
 * movement the concept names: a write-down against the uppskrivningsfond is
 * not an uppskrivning, and a krona left on the total of a transfer is the
 * rounding to whole kronor. Such a figure has no concept. "Förändring inom
 * eller minskning av eget kapital ..." (the total of a reservfond change)
 * takes the transfer the specification shows it for, nothing else.
 */
function describes(label: string, amount: number): boolean {
  if (/^minskning/i.test(label)) return amount <= 0
  if (/^ökning av/i.test(label)) return amount >= 0
  if (/^förändring inom (eller minskning av )?eget kapital/i.test(label)) return amount === 0
  return true
}

/**
 * `ForandringEgetKapital<Post><Movement>`. The K2 taxonomy spells one of
 * them without the l (ForandringEgetKapitaUppskrivningsfondFondemission):
 * the spelling the registry holds wins.
 */
function movementConcept(registry: TaxonomyRegistry, postKey: string, suffix: string): string {
  const name = `ForandringEgetKapital${postKey}${suffix}`
  const misspelled = `ForandringEgetKapita${postKey}${suffix}`
  return !getConcept(registry, name) && getConcept(registry, misspelled) ? misspelled : name
}

/** The contexts one year of the equity specification is tagged in. */
interface EquityYearContexts {
  /** The year's duration context. */
  period: string
  /** Balance at the year's start (the previous balance date); null when the year opens on nothing (openingBalanceContext). */
  opening: string | null
  /** Balance at the year's end. */
  closing: string
}

/** The context of the year's opening row: null when no post opens on anything. */
export function equityOpeningContext(
  writer: FactWriter,
  input: Pick<IxbrlArsredovisningInput, 'period'>,
  equity: Pick<K3EquityInput, 'posts'>,
): string | null {
  return openingBalanceContext(writer, input.period, equity.posts.some((post) => post.opening !== 0))
}

/**
 * One year of the equity specification as a table: one column per post with
 * anything in it, plus the total. Returns the table without a heading.
 */
export function renderEquityTable(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  equity: Pick<K3EquityInput, 'kinds' | 'rowLabels'>,
  yearPosts: K3EquityInput['posts'],
  ctx: EquityYearContexts,
  warnings: string[],
): string {
  const k3 = equity.rowLabels === 'k3'
  const posts = yearPosts.filter(
    (post) => post.opening !== 0 || post.closing !== 0 || Object.values(post.movements).some((amount) => amount !== 0),
  )
  if (posts.length === 0) return ''
  const td = (content: string): string => el('td', { class: 'num' }, content)
  const head = el(
    'tr',
    {},
    el('th', {}, 'Förändringar i eget kapital') +
      posts.map((post) => el('th', { class: 'num' }, escapeText(post.label))).join('') +
      el('th', { class: 'num' }, 'Totalt'),
  )
  const rows: string[] = [head]
  const total = (pick: (post: (typeof posts)[number]) => number) => posts.reduce((sum, post) => sum + pick(post), 0)

  // A year that opens on nothing has no balance date before it: no opening row.
  const opening = ctx.opening
  if (opening) {
    rows.push(
      el(
        'tr',
        {},
        el('th', {}, escapeText(equityBalanceLabel('opening', equity.rowLabels))) +
          posts.map((post) => td(writer.money(post.concept, opening, post.opening))).join('') +
          td(writer.money('EgetKapital', opening, total((post) => post.opening))),
      ),
    )
  }

  const untagged = new Set<string>()
  const movementRow = (kind: string, label: string): string | null => {
    const amounts = posts.map((post) => post.movements[kind] ?? 0)
    if (amounts.every((amount) => amount === 0)) return null
    const suffix = FSCIE_MOVEMENT[kind] ?? (k3 ? K3_FSCIE_MOVEMENT[kind] : undefined) ?? null
    const irregular = k3 ? K3_IRREGULAR_CONCEPTS[kind] : undefined
    const conceptOf = (postKey: string | undefined): string | null =>
      postKey ? irregular?.[postKey] ?? (suffix ? movementConcept(registry, postKey, suffix) : null) : null
    // The fact of a figure, when the registry has the concept and the
    // concept describes a change of this sign (describes above).
    const tagged = (concept: string | null, amount: number): string | null => {
      const definition = concept ? getConcept(registry, concept) : null
      if (!concept || !definition || !describes(definition.label, amount)) return null
      // An instant movement concept (the effect of a correction or a change
      // of principle) adjusts the opening balance: it is tagged at the year's
      // start, the previous year's balance date.
      return flowFact(writer, registry, concept, definition.periodType === 'instant' ? ctx.opening : ctx.period, amount)
    }
    const cells = posts.map((post, index) => {
      const amount = amounts[index]
      if (amount === 0) return td('')
      const fact = k3 && k3MatrixRefuses(kind, post.concept, amount) ? null : tagged(conceptOf(FSCIE_POST_KEY[post.concept]), amount)
      if (fact === null) untagged.add(`${label} (${post.label})`)
      return td(fact ?? signedSek(amount))
    })
    const sum = amounts.reduce((a, b) => a + b, 0)
    const totalFact = tagged(irregular?.Totalt ?? (suffix ? `ForandringEgetKapitalTotalt${suffix}` : null), sum)
    if (totalFact === null) untagged.add(`${label} (totalt)`)
    return el('tr', {}, el('th', {}, escapeText(label)) + cells.join('') + td(totalFact ?? signedSek(sum)))
  }

  // K3: the opening adjustments under their heading (a presentation row of
  // the taxonomy, ForandringEgetKapital<Post>JusteringarIngaendeBalansAbstract,
  // with no facts), then Justerad ingående balans
  // (ForandringEgetKapitalJusterad<Post>, an instant), both at the year's
  // start as the adjustments are.
  const adjustmentKinds: readonly string[] = equityOpeningAdjustmentKinds(equity.rowLabels)
  const labels = new Map(equity.kinds.map(({ kind, label }) => [kind, label]))
  const adjustments = adjustmentKinds.flatMap((kind) => {
    const label = labels.get(kind)
    const row = label === undefined ? null : movementRow(kind, label)
    return row === null ? [] : [row]
  })
  if (adjustments.length > 0) {
    const { heading, adjusted } = K3_OPENING_ADJUSTMENT_ROWS
    const balanceFact = (concept: string | null, amount: number): string | null =>
      concept && opening && getConcept(registry, concept) ? writer.money(concept, opening, amount) : null
    const adjustedOf = (post: (typeof posts)[number]) => adjustedOpeningBalance(post.opening, post.movements)
    const cells = posts.map((post) => {
      const postKey = FSCIE_POST_KEY[post.concept]
      const fact = balanceFact(postKey ? `ForandringEgetKapitalJusterad${postKey}` : null, adjustedOf(post))
      if (fact === null) untagged.add(`${adjusted} (${post.label})`)
      return td(fact ?? signedSek(adjustedOf(post)))
    })
    const sum = total(adjustedOf)
    const totalFact = balanceFact('ForandringEgetKapitalJusteradTotalt', sum)
    if (totalFact === null) untagged.add(`${adjusted} (totalt)`)
    rows.push(
      el('tr', {}, el('th', {}, escapeText(heading)) + posts.map(() => td('')).join('') + td('')),
      ...adjustments,
      el('tr', { class: 'subtotal' }, el('th', {}, escapeText(adjusted)) + cells.join('') + td(totalFact ?? signedSek(sum))),
    )
  }
  for (const { kind, label } of equity.kinds) {
    if (adjustmentKinds.includes(kind)) continue
    const row = movementRow(kind, label)
    if (row !== null) rows.push(row)
  }
  if (untagged.size > 0) {
    warnings.push(
      `Förändringar i eget kapital: ${[...untagged].join(', ')} har inget eget begrepp i taxonomin och lämnas otaggade: granska raderna innan inlämning.`,
    )
  }

  rows.push(
    el(
      'tr',
      { class: 'subtotal' },
      el('th', {}, escapeText(equityBalanceLabel('closing', equity.rowLabels))) +
        posts.map((post) => td(writer.money(post.concept, ctx.closing, post.closing))).join('') +
        td(writer.money('EgetKapital', ctx.closing, total((post) => post.closing))),
    ),
  )
  return el('table', { class: tableClass(posts.length) }, rows.join(''))
}

/**
 * One column per post is more than a sheet holds at the document's size: the
 * column headings wrap, and from five posts the type shrinks in steps
 * (layout.ts), so the Totalt column stays on the sheet in print.
 */
function tableClass(posts: number): string {
  if (posts > 8) return 'ar-equity ar-cols-xl'
  if (posts > 6) return 'ar-equity ar-cols-l'
  if (posts > 4) return 'ar-equity ar-cols-m'
  return 'ar-equity'
}
