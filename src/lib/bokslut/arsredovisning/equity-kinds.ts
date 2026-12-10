/**
 * The kinds of movement in the specification of changes in equity (K3 6.3
 * a-e), as stable keys with their printed labels. A module of its own so the
 * request schemas can name the kinds without loading the specification
 * builder (and the ledger reads behind it).
 */
import { sumOre } from '@/lib/money'

/**
 * Movement kinds, stable keys (P3 maps them to taxonomy concepts). The group
 * is the K3 6.3 letter the kind answers.
 */
export type EquityMovementKind =
  | 'arets_resultat'
  | 'rattelse_av_fel'
  | 'andrad_redovisningsprincip'
  | 'uppskrivning'
  | 'verkligt_varde'
  | 'ovriga_direkt_mot_eget_kapital'
  | 'utdelning'
  | 'aktieagartillskott'
  | 'aterbetalt_tillskott'
  | 'nyemission'
  | 'insatser_inbetalda'
  | 'insatser_aterbetalda'
  | 'andra_vardeoverforingar'
  | 'resultatdisposition'
  | 'fondemission'
  | 'omforing'
  | 'ovrigt'
  // K3 only (K3_ONLY_KINDS): rows of K3's eget kapital matrix that are
  // omföringar or direct-to-equity items of their own.
  | 'forandring_reservfond'
  | 'tackning_forlust'
  | 'aktivering_utvecklingsutgifter'
  | 'upplosning_fond_utvecklingsutgifter'
  | 'skatteeffekt'
  | 'minskning_aktiekapital'
  | 'minskning_bunden_overkursfond'
  | 'upplosning_uppskrivningsfond'

export interface EquityMovementKindInfo {
  kind: EquityMovementKind
  /** The row label in the årsredovisning (Swedish, statutory document text). */
  label: string
  /** K3 6.3: a = result, b = retroactive/error, c = direct to equity, d = owners, e = omföringar. */
  group: 'a' | 'b' | 'c' | 'd' | 'e' | 'unclassified'
}

/** Kinds in presentation order (K3 6.3 a-e). */
export const EQUITY_MOVEMENT_KINDS: readonly EquityMovementKindInfo[] = [
  { kind: 'rattelse_av_fel', label: 'Effekt av rättelse av fel', group: 'b' },
  { kind: 'andrad_redovisningsprincip', label: 'Effekt av ändrad redovisningsprincip', group: 'b' },
  { kind: 'resultatdisposition', label: 'Disposition enligt stämmans beslut', group: 'e' },
  { kind: 'utdelning', label: 'Utdelning', group: 'd' },
  { kind: 'aktieagartillskott', label: 'Erhållna tillskott', group: 'd' },
  { kind: 'aterbetalt_tillskott', label: 'Återbetalda tillskott', group: 'd' },
  { kind: 'nyemission', label: 'Nyemission', group: 'd' },
  { kind: 'insatser_inbetalda', label: 'Inbetalda insatser', group: 'd' },
  { kind: 'insatser_aterbetalda', label: 'Återbetalda insatser', group: 'd' },
  { kind: 'andra_vardeoverforingar', label: 'Andra värdeöverföringar till ägare', group: 'd' },
  { kind: 'fondemission', label: 'Fondemission', group: 'e' },
  // Minskning av aktiekapital and Minskning av bunden överkursfond: K3 only,
  // in the matrix's order (sheet K3 ÅR rows 16-19). Each label is the row
  // heading of the K3 element list (k3-ab-arsredovisning-2021-10-31 rev
  // 2026-08-31, sheet Förändringar i eget kapital); the matrix sheet spells
  // the bunden överkursfond row "överskursfond".
  { kind: 'minskning_aktiekapital', label: 'Minskning av aktiekapital', group: 'e' },
  { kind: 'forandring_reservfond', label: 'Förändring av reservfond', group: 'e' },
  { kind: 'minskning_bunden_overkursfond', label: 'Minskning av bunden överkursfond', group: 'e' },
  { kind: 'tackning_forlust', label: 'Täckning av förlust', group: 'e' },
  { kind: 'aktivering_utvecklingsutgifter', label: 'Aktivering av utvecklingsutgifter', group: 'e' },
  { kind: 'upplosning_fond_utvecklingsutgifter', label: 'Upplösning av fond för utvecklingsutgifter', group: 'e' },
  { kind: 'omforing', label: 'Omföring mellan poster i eget kapital', group: 'e' },
  { kind: 'uppskrivning', label: 'Uppskrivning av anläggningstillgångar', group: 'c' },
  // K3 only: the matrix's row after Uppskrivning av anläggningstillgång (row 25).
  { kind: 'upplosning_uppskrivningsfond', label: 'Upplösning av uppskrivningsfond', group: 'e' },
  { kind: 'verkligt_varde', label: 'Förändring av verkligt värde', group: 'c' },
  { kind: 'skatteeffekt', label: 'Skatteeffekt', group: 'c' },
  { kind: 'ovriga_direkt_mot_eget_kapital', label: 'Övriga poster redovisade direkt mot eget kapital', group: 'c' },
  { kind: 'ovrigt', label: 'Övriga förändringar', group: 'unclassified' },
  { kind: 'arets_resultat', label: 'Årets resultat', group: 'a' },
]

const KIND_INFO = new Map(EQUITY_MOVEMENT_KINDS.map((info) => [info.kind, info]))

/**
 * The row labels of a K2 årsredovisning where the K2 taxonomy names the row
 * differently (se-gen-base, "Förändringar i eget kapital"): the document
 * prints the taxonomy's own rubrik, so nothing has to be logged as a changed
 * rubrik in the iXBRL document (Bolagsverket's tillämpningsanvisning 2.20).
 * A kind the K2 taxonomy has no row for keeps the general label.
 */
const K2_LABELS: Partial<Record<EquityMovementKind, string>> = {
  resultatdisposition: 'Balanseras i ny räkning',
  utdelning: 'Vinstutdelning',
  aktieagartillskott: 'Erhållna aktieägartillskott',
  aterbetalt_tillskott: 'Återbetalning av aktieägartillskott',
  uppskrivning: 'Uppskrivning av anläggningstillgång',
}

/**
 * The row labels of a K3 årsredovisning where the K3 taxonomy names the row
 * differently: the row headings of its eget kapital matrix
 * (forandring-eget-kapital-k3-k3k-20211031-ab, sheet K3 ÅR), which the
 * K3 example årsredovisningar on taxonomier.se print. The kinds only K3 has carry those
 * headings as their general label already.
 */
const K3_LABELS: Partial<Record<EquityMovementKind, string>> = {
  andrad_redovisningsprincip: 'Effekt av byte av redovisningsprincip',
  resultatdisposition: 'Balanseras i ny räkning',
  aktieagartillskott: 'Erhållna aktieägartillskott',
  aterbetalt_tillskott: 'Återbetalning av aktieägartillskott',
  uppskrivning: 'Uppskrivning av anläggningstillgång',
  verkligt_varde: 'Värdering till verkligt värde',
}

/**
 * Whose taxonomy names the rows: 'k2' or 'k3' on a report built since that
 * regelverk's row labels existed; absent on a version locked before, which
 * keeps the general labels it was signed with.
 */
export type EquityRowLabels = 'k2' | 'k3'

const TAXONOMY_LABELS: Record<EquityRowLabels, Partial<Record<EquityMovementKind, string>>> = { k2: K2_LABELS, k3: K3_LABELS }

/** The row label of a kind, as the year's regelverk prints it (the general label when not said). */
export function equityMovementLabel(kind: EquityMovementKind, rowLabels?: EquityRowLabels): string {
  return (rowLabels ? TAXONOMY_LABELS[rowLabels][kind] : undefined) ?? KIND_INFO.get(kind)?.label ?? kind
}

/**
 * The opening and closing rows: Ingående and Utgående balans in K3's matrix
 * and the K3 examples on taxonomier.se, Belopp vid årets ingång and utgång
 * otherwise (K2, and a version locked before the K3 labels).
 */
export function equityBalanceLabel(row: 'opening' | 'closing', rowLabels?: EquityRowLabels): string {
  if (rowLabels === 'k3') return row === 'opening' ? 'Ingående balans' : 'Utgående balans'
  return row === 'opening' ? 'Belopp vid årets ingång' : 'Belopp vid årets utgång'
}

/**
 * K3's eget kapital matrix (forandring-eget-kapital-k3-k3k-20211031-ab,
 * sheet K3 ÅR) adjusts the opening balance before the year's changes: under
 * Justering av ingående balans the Effekt av byte av redovisningsprincip and
 * the Effekt av rättelse av fel, the effects K3 6.3 b asks the specification
 * for ("Effekterna av retroaktiv tillämpning och effekten av rättelse av fel
 * enligt kapitel 10"), then Justerad ingående balans. These are the kinds,
 * in the matrix's order. The first K3 year after K2 has one, its transition
 * verifikat (K3_TRANSITION_KIND): K3 35.11 books the differences "direkt
 * mot eget kapital i ingångsbalansräkningen". A K2 table has no such rows
 * and prints the kinds among the year's changes.
 */
export const K3_OPENING_ADJUSTMENT_KINDS: readonly EquityMovementKind[] = ['andrad_redovisningsprincip', 'rattelse_av_fel']

/**
 * The rows around them, as the K3 element list names them
 * (k3-ab-arsredovisning-2021-10-31, Förändringar i eget kapital: the
 * presentation concepts ForandringEgetKapital<Post>JusteringarIngaendeBalansAbstract
 * and the facts ForandringEgetKapitalJusterad<Post>). The matrix sheet heads
 * the first one in the plural.
 */
export const K3_OPENING_ADJUSTMENT_ROWS = {
  heading: 'Justering av ingående balans',
  adjusted: 'Justerad ingående balans',
} as const

/** The kinds a table with these row labels prints as opening adjustments: K3's, none otherwise. */
export function equityOpeningAdjustmentKinds(rowLabels?: EquityRowLabels): readonly EquityMovementKind[] {
  return rowLabels === 'k3' ? K3_OPENING_ADJUSTMENT_KINDS : []
}

/** Justerad ingående balans of a post or of the total: the opening balance plus the opening adjustments. */
export function adjustedOpeningBalance(opening: number, movements: Partial<Record<string, number>>): number {
  return sumOre([opening, ...K3_OPENING_ADJUSTMENT_KINDS.map((kind) => movements[kind] ?? 0)])
}

/**
 * Kinds only a K3 specification has (rowLabels 'k3'): the K2 taxonomy's
 * mapping has no row for them, so a K2 report keeps them in omföring and
 * övriga förändringar as it always has, and ignores a user's choice of one.
 */
export const K3_ONLY_KINDS: ReadonlySet<EquityMovementKind> = new Set<EquityMovementKind>([
  'forandring_reservfond',
  'tackning_forlust',
  'aktivering_utvecklingsutgifter',
  'upplosning_fond_utvecklingsutgifter',
  'skatteeffekt',
  'minskning_aktiekapital',
  'minskning_bunden_overkursfond',
  'upplosning_uppskrivningsfond',
])

/**
 * The K3 disclosure requirement of the specification of changes in equity
 * (disclosures/k3-mindre.ts; ÅRL 6 kap. 2 § andra stycket, K3 6.3). The
 * specification itself is generated from the books; the text of the answer
 * is the user's own comment, printed under it and tagged
 * ForandringEgetKapitalKommentar ("Kommentar till förändringar i eget
 * kapital" in the K3 taxonomy, k3-ab-arsredovisning-2021-10-31, sheet
 * Förändringar i eget kapital).
 */
export const EQUITY_REQUIREMENT_ID = 'fb.eget_kapital'

/**
 * The kind of the transition verifikat of the first K3 year after K2 (K3
 * kapitel 35, k3_transitions.journal_entry_id): the books say what it is, so
 * no user choice replaces it. K3 35.11: the differences between the
 * principles applied before and K3's "redovisas direkt mot eget kapital i
 * ingångsbalansräkningen", whose items K3 35.8 asks "med retroaktiv
 * tillämpning av redovisningsprinciper och värderingsregler i detta allmänna
 * råd" (kommentar: "som om denna princip alltid hade tillämpats (se kapitel
 * 10)"). K3 6.3 b asks the specification for "Effekterna av retroaktiv
 * tillämpning", which K3's eget kapital matrix shows under Justering av
 * ingående balans as Effekt av byte av redovisningsprincip
 * (ForandringEgetKapital<Post>EffektByteRedovisningsprincip).
 */
export const K3_TRANSITION_KIND: EquityMovementKind = 'andrad_redovisningsprincip'

/**
 * Kinds the user may assign to an equity verifikat
 * (equity_movement_overrides): any of them to one the ledger cannot
 * classify, and on a K3 year täckning av förlust to a transfer the
 * specification lists in loss_cover_transfers. A K3 year refuses a choice
 * its eget kapital matrix cannot show (equity-specification.ts).
 */
export const USER_CLASSIFIABLE_KINDS: readonly EquityMovementKind[] = [
  'rattelse_av_fel',
  'andrad_redovisningsprincip',
  'uppskrivning',
  'verkligt_varde',
  'ovriga_direkt_mot_eget_kapital',
  'utdelning',
  'aktieagartillskott',
  'aterbetalt_tillskott',
  'nyemission',
  'andra_vardeoverforingar',
  'omforing',
  // K3 only: a fund taken to cover a loss (ÅRL 4 kap. 7 § första stycket 2)
  // is a decision the accounts do not show; the tax on an item booked
  // against equity (K3 29.8, 29.22) may be booked on its own.
  'tackning_forlust',
  'skatteeffekt',
]

/**
 * The kinds offered for a verifikat the ledger cannot classify: all but
 * täckning av förlust, a transfer between equity posts that such a
 * verifikat (it moves equity against other accounts) never is.
 */
export const UNCLASSIFIED_CHOICE_KINDS: readonly EquityMovementKind[] = USER_CLASSIFIABLE_KINDS.filter(
  (kind) => kind !== 'tackning_forlust',
)

/**
 * Cells of K3's eget kapital matrix whose label reads both ways but whose
 * text is black, which the matrix's sheet Färgkodning reads as "positvt och
 * noll värde" (green text: "både positivt och negativt värde"): the cell
 * takes an increase of its post, never a decrease
 * (forandring-eget-kapital-k3-k3k-20211031-ab_rev20260831.xlsx, sheet
 * Förändring EK K3 ÅR). Of the rows the specification tags only fri
 * överkursfond's Skatteeffekt ("Ökning (minkning) av fri överkursfond till
 * följd av skatteeffekt på emissionsutgifter", black). The other black cells
 * say their one direction in the label ("Minskning av", "Ökning av",
 * "Förändring inom eget kapital"), which the iXBRL table reads off it.
 */
const K3_INCREASE_ONLY_CELLS: Readonly<Partial<Record<EquityMovementKind, readonly string[]>>> = {
  skatteeffekt: ['Overkursfond'],
}

/**
 * Whether K3's eget kapital matrix has no place for this movement of a post
 * (credit-positive `amount`) in the row of `kind`: a decrease in a cell that
 * takes increases only (K3_INCREASE_ONLY_CELLS).
 */
export function k3MatrixRefuses(kind: string, concept: string, amount: number): boolean {
  return amount < 0 && (K3_INCREASE_ONLY_CELLS[kind as EquityMovementKind]?.includes(concept) ?? false)
}
