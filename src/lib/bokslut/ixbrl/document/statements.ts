/**
 * The resultaträkning and balansräkning as data: one row list per framework
 * (K2 AB risbs 2024-09-12, K3 AB risbs 2021-10-31), read by both documents: the
 * iXBRL below and the PDF (arsredovisning/statement-rows.ts). The K3 lists
 * follow the K3 forms' presentation linkbases (fisbn, fbs) in order; the K2
 * lists reproduce the layout the K2 document has always had.
 *
 * Amounts come from the mapper: posts from `rr`/`br` (concept-keyed), sums
 * from `totals`. A group is printed only when its total is non-zero in
 * either year; a post only when it is non-zero, unless `alwaysShow`
 * (printedRows, the one reading of that rule).
 */

import type { NoteReferences } from '@/lib/bokslut/arsredovisning/note-references'
import type { K2MappingResult } from '../k2-mapper'
import type { ConceptAmount, ConceptAmounts } from '../types'
import type { FactWriter } from './ix'
import { moneyRow, sectionRow } from './layout'
import { el, escapeText } from './xml'

/**
 * The sums only K3's lists print: the subsections the K3 form sums of its
 * own (K3 element list rev 2026-08-31, sheet Balansräkning, rows 92, 102
 * and 113). toK3Presentation adds them to a K3 report's totals; a K2
 * mapping never carries them.
 */
export interface K3Subtotals {
  avsattningarPensioner: ConceptAmount
  skulderKreditinstitutLangfristiga: ConceptAmount
  skulderKreditinstitutKortfristiga: ConceptAmount
}

/** The totals a row list reads: the mapper's, and K3's own sums for a K3 list. */
export type StatementTotals = K2MappingResult['totals'] & Partial<K3Subtotals>

export type TotalKey = keyof K2MappingResult['totals'] | keyof K3Subtotals

export type StatementNode =
  | {
      kind: 'post'
      label: string
      concept: string
      indent?: boolean
      displayMinus?: boolean
      alwaysShow?: boolean
    }
  | {
      kind: 'sum'
      label: string
      concept: string
      total: TotalKey
      rowClass: 'subtotal' | 'total'
      displayMinus?: boolean
    }
  | { kind: 'heading'; label: string; level: 'section' | 'subsection' }
  | {
      kind: 'group'
      showIf: TotalKey
      children: StatementNode[]
      /** K3's lists (k3Rows): the group prints when a post in it has an amount, even when its total is 0. */
      everyRowWithAmount?: true
    }

const post = (
  label: string,
  concept: string,
  opts: { indent?: boolean; displayMinus?: boolean; alwaysShow?: boolean } = {},
): StatementNode => ({ kind: 'post', label, concept, indent: opts.indent ?? true, ...opts })
const cost = (label: string, concept: string): StatementNode => post(label, concept, { displayMinus: true })
const subtotal = (label: string, concept: string, total: TotalKey, displayMinus = false): StatementNode => ({
  kind: 'sum',
  label,
  concept,
  total,
  rowClass: 'subtotal',
  displayMinus,
})
const grandTotal = (label: string, concept: string, total: TotalKey): StatementNode => ({
  kind: 'sum',
  label,
  concept,
  total,
  rowClass: 'total',
})
const section = (label: string): StatementNode => ({ kind: 'heading', label, level: 'section' })
const subsection = (label: string): StatementNode => ({ kind: 'heading', label, level: 'subsection' })
const group = (showIf: TotalKey, ...children: StatementNode[]): StatementNode => ({ kind: 'group', showIf, children })

/**
 * A K3 list: each of its groups prints whenever a post in it has an amount,
 * though the posts net to a total of 0 (two skulder till kreditinstitut that
 * cancel out, a fund carved out against another reserve). Each post is shown
 * on its own (ÅRL 3 kap. 4 §), and K2's list shows these balances as posts
 * outside any group or in one post; K2's lists are left as they print.
 */
function k3Rows(rows: readonly StatementNode[]): StatementNode[] {
  return rows.map((row) => (row.kind === 'group' ? { ...row, everyRowWithAmount: true, children: k3Rows(row.children) } : row))
}

// ---- resultaträkning (kostnadsslagsindelad) --------------------------------

function resultatrakning(otherAppropriations: string, ownAppropriations: StatementNode[] = []): StatementNode[] {
  return [
    section('Rörelseintäkter, lagerförändringar m.m.'),
    post('Nettoomsättning', 'Nettoomsattning', { alwaysShow: true }),
    post(
      'Förändring av lager av produkter i arbete, färdiga varor och pågående arbete för annans räkning',
      'ForandringLagerProdukterIArbeteFardigaVarorPagaendeArbetenAnnansRakning',
    ),
    post('Aktiverat arbete för egen räkning', 'AktiveratArbeteEgenRakning'),
    post('Övriga rörelseintäkter', 'OvrigaRorelseintakter'),
    subtotal('Summa rörelseintäkter, lagerförändringar m.m.', 'RorelseintakterLagerforandringarMm', 'rorelseintakter'),
    section('Rörelsekostnader'),
    cost('Råvaror och förnödenheter', 'RavarorFornodenheterKostnader'),
    cost('Handelsvaror', 'HandelsvarorKostnader'),
    cost('Övriga externa kostnader', 'OvrigaExternaKostnader'),
    cost('Personalkostnader', 'Personalkostnader'),
    cost(
      'Av- och nedskrivningar av materiella och immateriella anläggningstillgångar',
      'AvskrivningarNedskrivningarMateriellaImmateriellaAnlaggningstillgangar',
    ),
    cost(
      'Nedskrivningar av omsättningstillgångar utöver normala nedskrivningar',
      'NedskrivningarOmsattningstillgangarUtoverNormalaNedskrivningar',
    ),
    cost('Övriga rörelsekostnader', 'OvrigaRorelsekostnader'),
    subtotal('Summa rörelsekostnader', 'Rorelsekostnader', 'rorelsekostnader', true),
    subtotal('Rörelseresultat', 'Rorelseresultat', 'rorelseresultat'),
    section('Finansiella poster'),
    post('Resultat från andelar i koncernföretag', 'ResultatAndelarKoncernforetag'),
    post(
      'Resultat från andelar i intresseföretag och gemensamt styrda företag',
      'ResultatAndelarIntresseforetagGemensamtStyrda',
    ),
    post('Resultat från övriga företag som det finns ett ägarintresse i', 'ResultatOvrigaforetagAgarintresse'),
    post('Resultat från övriga finansiella anläggningstillgångar', 'ResultatOvrigaFinansiellaAnlaggningstillgangar'),
    post('Övriga ränteintäkter och liknande resultatposter', 'OvrigaRanteintakterLiknandeResultatposter'),
    cost(
      'Nedskrivningar av finansiella anläggningstillgångar och kortfristiga placeringar',
      'NedskrivningarFinansiellaAnlaggningstillgangarKortfristigaPlaceringar',
    ),
    cost('Räntekostnader och liknande resultatposter', 'RantekostnaderLiknandeResultatposter'),
    subtotal('Summa finansiella poster', 'FinansiellaPoster', 'finansiellaPoster'),
    subtotal('Resultat efter finansiella poster', 'ResultatEfterFinansiellaPoster', 'resultatEfterFinansiellaPoster'),
    group(
      'bokslutsdispositioner',
      section('Bokslutsdispositioner'),
      post('Erhållna koncernbidrag', 'ErhallnaKoncernbidrag'),
      cost('Lämnade koncernbidrag', 'LamnadeKoncernbidrag'),
      post('Förändring av periodiseringsfonder', 'ForandringPeriodiseringsfond'),
      post('Förändring av överavskrivningar', 'ForandringOveravskrivningar'),
      ...ownAppropriations,
      post('Övriga bokslutsdispositioner', otherAppropriations),
      subtotal('Summa bokslutsdispositioner', 'Bokslutsdispositioner', 'bokslutsdispositioner'),
    ),
    subtotal('Resultat före skatt', 'ResultatForeSkatt', 'resultatForeSkatt'),
    section('Skatter'),
    cost('Skatt på årets resultat', 'SkattAretsResultat'),
    cost('Övriga skatter', 'OvrigaSkatter'),
    grandTotal('Årets resultat', 'AretsResultat', 'aretsResultat'),
  ]
}

/** K2 AB risbs 2024-09-12. */
export const K2_RESULTATRAKNING: StatementNode[] = resultatrakning('OvrigaBokslutsdispositioner')

/**
 * K3 AB risbs 2021-10-31 (fisbn): K3 names the other appropriations
 * AndraBokslutsdispositioner, and förändring av ersättningsfonder (BAS 886x)
 * is a post of its own before them (K3 element list rev 2026-08-31, sheet
 * Kostnadsslagsindelad resultaträkning, rows 44-45; toK3Presentation).
 */
export const K3_RESULTATRAKNING: StatementNode[] = k3Rows(resultatrakning('AndraBokslutsdispositioner', [
  post('Förändring av ersättningsfonder', 'ForandringErsattningsfond'),
]))

// ---- balansräkning ------------------------------------------------------------

/** K2 AB risbs 2024-09-12: assets. */
export const K2_BALANSRAKNING_TILLGANGAR: StatementNode[] = [
  post('Tecknat men ej inbetalt kapital', 'TecknatEjInbetaltKapital', { indent: false }),
  section('Anläggningstillgångar'),
  group(
    'immateriellaAnlaggningstillgangar',
    subsection('Immateriella anläggningstillgångar'),
    post('Koncessioner, patent, licenser, varumärken samt liknande rättigheter', 'KoncessionerPatentLicenserVarumarkenLiknandeRattigheter'),
    post('Hyresrätter och liknande rättigheter', 'HyresratterLiknandeRattigheter'),
    post('Goodwill', 'Goodwill'),
    post('Förskott avseende immateriella anläggningstillgångar', 'ForskottImmateriellaAnlaggningstillgangar'),
    subtotal('Summa immateriella anläggningstillgångar', 'ImmateriellaAnlaggningstillgangar', 'immateriellaAnlaggningstillgangar'),
  ),
  group(
    'materiellaAnlaggningstillgangar',
    subsection('Materiella anläggningstillgångar'),
    post('Byggnader och mark', 'ByggnaderMark'),
    post('Maskiner och andra tekniska anläggningar', 'MaskinerAndraTekniskaAnlaggningar'),
    post('Inventarier, verktyg och installationer', 'InventarierVerktygInstallationer'),
    post('Förbättringsutgifter på annans fastighet', 'ForbattringsutgifterAnnansFastighet'),
    post('Övriga materiella anläggningstillgångar', 'OvrigaMateriellaAnlaggningstillgangar'),
    post('Pågående nyanläggningar och förskott avseende materiella anläggningstillgångar', 'PagaendeNyanlaggningarForskottMateriellaAnlaggningstillgangar'),
    subtotal('Summa materiella anläggningstillgångar', 'MateriellaAnlaggningstillgangar', 'materiellaAnlaggningstillgangar'),
  ),
  group(
    'finansiellaAnlaggningstillgangar',
    subsection('Finansiella anläggningstillgångar'),
    post('Andelar i koncernföretag', 'AndelarKoncernforetag'),
    post('Fordringar hos koncernföretag', 'FordringarKoncernforetagLangfristiga'),
    post('Andelar i intresseföretag och gemensamt styrda företag', 'AndelarIntresseforetagGemensamtStyrdaForetag'),
    post('Fordringar hos intresseföretag och gemensamt styrda företag', 'FordringarIntresseforetagGemensamtStyrdaForetagLangfristiga'),
    post('Ägarintressen i övriga företag', 'AgarintressenOvrigaForetag'),
    post('Fordringar hos övriga företag som det finns ett ägarintresse i', 'FordringarOvrigaForetagAgarintresseLangfristiga'),
    post('Andra långfristiga värdepappersinnehav', 'AndraLangfristigaVardepappersinnehav'),
    post('Lån till delägare eller närstående', 'LanDelagareNarstaende'),
    post('Andra långfristiga fordringar', 'AndraLangfristigaFordringar'),
    subtotal('Summa finansiella anläggningstillgångar', 'FinansiellaAnlaggningstillgangar', 'finansiellaAnlaggningstillgangar'),
  ),
  subtotal('Summa anläggningstillgångar', 'Anlaggningstillgangar', 'anlaggningstillgangar'),
  section('Omsättningstillgångar'),
  group(
    'varulager',
    subsection('Varulager m.m.'),
    post('Råvaror och förnödenheter', 'LagerRavarorFornodenheter'),
    post('Varor under tillverkning', 'LagerVarorUnderTillverkning'),
    post('Färdiga varor och handelsvaror', 'LagerFardigaVarorHandelsvaror'),
    post('Pågående arbete för annans räkning', 'PagaendeArbetenAnnansRakningOmsattningstillgangar'),
    post('Förskott till leverantörer', 'ForskottTillLeverantorer'),
    post('Övriga lagertillgångar', 'OvrigaLagertillgangar'),
    subtotal('Summa varulager m.m.', 'VarulagerMm', 'varulager'),
  ),
  subsection('Kortfristiga fordringar'),
  post('Kundfordringar', 'Kundfordringar'),
  post('Fordringar hos koncernföretag', 'FordringarKoncernforetagKortfristiga'),
  post('Fordringar hos intresseföretag och gemensamt styrda företag', 'FordringarIntresseforetagGemensamtStyrdaForetagKortfristiga'),
  post('Fordringar hos övriga företag som det finns ett ägarintresse i', 'FordringarOvrigaforetagAgarintresseKortfristiga'),
  post('Övriga fordringar', 'OvrigaFordringarKortfristiga', { alwaysShow: true }),
  post('Upparbetad men ej fakturerad intäkt', 'UpparbetadEjFaktureradIntakt'),
  post('Förutbetalda kostnader och upplupna intäkter', 'ForutbetaldaKostnaderUpplupnaIntakter'),
  subtotal('Summa kortfristiga fordringar', 'KortfristigaFordringar', 'kortfristigaFordringar'),
  group(
    'kortfristigaPlaceringar',
    subsection('Kortfristiga placeringar'),
    post('Andelar i koncernföretag', 'AndelarKoncernforetagKortfristiga'),
    post('Övriga kortfristiga placeringar', 'OvrigaKortfristigaPlaceringar'),
    subtotal('Summa kortfristiga placeringar', 'KortfristigaPlaceringar', 'kortfristigaPlaceringar'),
  ),
  subsection('Kassa och bank'),
  post('Kassa och bank', 'KassaBankExklRedovisningsmedel', { alwaysShow: true }),
  post('Redovisningsmedel', 'Redovisningsmedel'),
  subtotal('Summa kassa och bank', 'KassaBank', 'kassaBank'),
  subtotal('Summa omsättningstillgångar', 'Omsattningstillgangar', 'omsattningstillgangar'),
  grandTotal('Summa tillgångar', 'Tillgangar', 'tillgangar'),
]

/**
 * The label the K2 balance sheet prints an asset post with: the note on a
 * post carries the same name. Null for a concept that is no asset post.
 */
export function k2AssetPostLabel(concept: string): string | null {
  return postLabelIn(K2_BALANSRAKNING_TILLGANGAR, concept)
}

/** The label the K3 balance sheet prints an asset post with, or null. */
export function k3AssetPostLabel(concept: string): string | null {
  return postLabelIn(K3_BALANSRAKNING_TILLGANGAR, concept)
}

function postLabelIn(nodes: readonly StatementNode[], concept: string): string | null {
  for (const node of nodes) {
    if (node.kind === 'post' && node.concept === concept) return node.label
    if (node.kind === 'group') {
      const label = postLabelIn(node.children, concept)
      if (label) return label
    }
  }
  return null
}

/** K2 AB risbs 2024-09-12: equity and liabilities. */
export const K2_BALANSRAKNING_EGET_KAPITAL_SKULDER: StatementNode[] = [
  section('Eget kapital'),
  subsection('Bundet eget kapital'),
  post('Aktiekapital', 'Aktiekapital', { alwaysShow: true }),
  post('Ej registrerat aktiekapital', 'EjRegistreratAktiekapital'),
  post('Bunden överkursfond', 'OverkursfondBunden'),
  post('Uppskrivningsfond', 'Uppskrivningsfond'),
  post('Reservfond', 'Reservfond'),
  subtotal('Summa bundet eget kapital', 'BundetEgetKapital', 'bundetEgetKapital'),
  subsection('Fritt eget kapital'),
  post('Överkursfond', 'Overkursfond'),
  post('Balanserat resultat', 'BalanseratResultat', { alwaysShow: true }),
  post('Årets resultat', 'AretsResultatEgetKapital', { alwaysShow: true }),
  subtotal('Summa fritt eget kapital', 'FrittEgetKapital', 'frittEgetKapital'),
  subtotal('Summa eget kapital', 'EgetKapital', 'egetKapital'),
  group(
    'obeskattadeReserver',
    section('Obeskattade reserver'),
    post('Periodiseringsfonder', 'Periodiseringsfonder'),
    post('Ackumulerade överavskrivningar', 'AckumuleradeOveravskrivningar'),
    post('Övriga obeskattade reserver', 'OvrigaObeskattadeReserver'),
    subtotal('Summa obeskattade reserver', 'ObeskattadeReserver', 'obeskattadeReserver'),
  ),
  group(
    'avsattningar',
    section('Avsättningar'),
    post('Avsättningar för pensioner och liknande förpliktelser enligt lag', 'AvsattningarPensionerLiknandeForpliktelserEnligtLag'),
    post('Övriga avsättningar för pensioner och liknande förpliktelser', 'OvrigaAvsattningarPensionerLiknandeForpliktelser'),
    post('Övriga avsättningar', 'OvrigaAvsattningar'),
    subtotal('Summa avsättningar', 'Avsattningar', 'avsattningar'),
  ),
  group(
    'langfristigaSkulder',
    section('Långfristiga skulder'),
    post('Obligationslån', 'Obligationslan'),
    post('Checkräkningskredit', 'CheckrakningskreditLangfristig'),
    post('Övriga skulder till kreditinstitut', 'OvrigaLangfristigaSkulderKreditinstitut'),
    post('Skulder till koncernföretag', 'SkulderKoncernforetagLangfristiga'),
    post('Skulder till intresseföretag och gemensamt styrda företag', 'SkulderIntresseforetagGemensamtStyrdaForetagLangfristiga'),
    post('Skulder till övriga företag som det finns ett ägarintresse i', 'SkulderOvrigaForetagAgarintresseLangfristiga'),
    post('Övriga skulder', 'OvrigaLangfristigaSkulder'),
    subtotal('Summa långfristiga skulder', 'LangfristigaSkulder', 'langfristigaSkulder'),
  ),
  section('Kortfristiga skulder'),
  post('Förskott från kunder', 'ForskottFranKunder'),
  post('Checkräkningskredit', 'CheckrakningskreditKortfristig'),
  post('Övriga skulder till kreditinstitut', 'OvrigaKortfristigaSkulderKreditinstitut'),
  post('Pågående arbete för annans räkning', 'PagaendeArbetenAnnansRakningKortfristigaSkulder'),
  post('Fakturerad men ej upparbetad intäkt', 'FaktureradEjUpparbetadIntakt'),
  post('Leverantörsskulder', 'Leverantorsskulder', { alwaysShow: true }),
  post('Växelskulder', 'Vaxelskulder'),
  post('Skulder till koncernföretag', 'SkulderKoncernforetagKortfristiga'),
  post('Skulder till intresseföretag och gemensamt styrda företag', 'SkulderIntresseforetagGemensamtStyrdaForetagKortfristiga'),
  post('Skulder till övriga företag som det finns ett ägarintresse i', 'SkulderOvrigaForetagAgarintresseKortfristiga'),
  post('Skatteskulder', 'Skatteskulder'),
  post('Övriga skulder', 'OvrigaKortfristigaSkulder', { alwaysShow: true }),
  post('Upplupna kostnader och förutbetalda intäkter', 'UpplupnaKostnaderForutbetaldaIntakter'),
  subtotal('Summa kortfristiga skulder', 'KortfristigaSkulder', 'kortfristigaSkulder'),
  grandTotal('Summa eget kapital och skulder', 'EgetKapitalSkulder', 'egetKapitalSkulder'),
]

/**
 * K3 AB risbs 2021-10-31 (fbs), in the form's presentation order. K3's own
 * posts (K3 4.3, 29.6, 29.19-29.20, ÅRL bilaga 1): balanserade utgifter för
 * utvecklingsarbeten, uppskjuten skattefordran, aktuell skattefordran (the
 * taxonomy spells it AktuellSkattefodran), fond för utvecklingsutgifter,
 * fond för verkligt värde, uppskjuten skatteskuld and avsättningar för
 * övriga skatter; färdiga varor and handelsvaror, and ersättningsfonder
 * (element list rev 2026-08-31, rows 37-38 and 85). The pension provisions
 * and the skulder till kreditinstitut are summed as the form sums them
 * (K3Subtotals). K2 names that K3 does not use are renamed
 * (ForskottImmateriella... → PagaendeUtvecklingsarbetenForskott...,
 * OvrigaObeskattadeReserver → AndraObeskattadeReserver) by the K3 mapping.
 */
export const K3_BALANSRAKNING_TILLGANGAR: StatementNode[] = k3Rows([
  post('Tecknat men ej inbetalt kapital', 'TecknatEjInbetaltKapital', { indent: false }),
  section('Anläggningstillgångar'),
  group(
    'immateriellaAnlaggningstillgangar',
    subsection('Immateriella anläggningstillgångar'),
    post('Balanserade utgifter för utvecklingsarbeten och liknande arbeten', 'BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten'),
    post('Koncessioner, patent, licenser, varumärken samt liknande rättigheter', 'KoncessionerPatentLicenserVarumarkenLiknandeRattigheter'),
    post('Hyresrätter och liknande rättigheter', 'HyresratterLiknandeRattigheter'),
    post('Goodwill', 'Goodwill'),
    post('Pågående utvecklingsarbeten och förskott avseende immateriella anläggningstillgångar', 'PagaendeUtvecklingsarbetenForskottImmateriellaAnlaggningstillgangar'),
    subtotal('Summa immateriella anläggningstillgångar', 'ImmateriellaAnlaggningstillgangar', 'immateriellaAnlaggningstillgangar'),
  ),
  group(
    'materiellaAnlaggningstillgangar',
    subsection('Materiella anläggningstillgångar'),
    post('Byggnader och mark', 'ByggnaderMark'),
    post('Maskiner och andra tekniska anläggningar', 'MaskinerAndraTekniskaAnlaggningar'),
    post('Inventarier, verktyg och installationer', 'InventarierVerktygInstallationer'),
    post('Förbättringsutgifter på annans fastighet', 'ForbattringsutgifterAnnansFastighet'),
    post('Pågående nyanläggningar och förskott avseende materiella anläggningstillgångar', 'PagaendeNyanlaggningarForskottMateriellaAnlaggningstillgangar'),
    post('Övriga materiella anläggningstillgångar', 'OvrigaMateriellaAnlaggningstillgangar'),
    subtotal('Summa materiella anläggningstillgångar', 'MateriellaAnlaggningstillgangar', 'materiellaAnlaggningstillgangar'),
  ),
  group(
    'finansiellaAnlaggningstillgangar',
    subsection('Finansiella anläggningstillgångar'),
    post('Andelar i koncernföretag', 'AndelarKoncernforetag'),
    post('Fordringar hos koncernföretag', 'FordringarKoncernforetagLangfristiga'),
    post('Andelar i intresseföretag och gemensamt styrda företag', 'AndelarIntresseforetagGemensamtStyrdaForetag'),
    post('Fordringar hos intresseföretag och gemensamt styrda företag', 'FordringarIntresseforetagGemensamtStyrdaForetagLangfristiga'),
    post('Ägarintressen i övriga företag', 'AgarintressenOvrigaForetag'),
    post('Fordringar hos övriga företag som det finns ett ägarintresse i', 'FordringarOvrigaForetagAgarintresseLangfristiga'),
    post('Andra långfristiga värdepappersinnehav', 'AndraLangfristigaVardepappersinnehav'),
    post('Lån till delägare eller närstående', 'LanDelagareNarstaende'),
    post('Uppskjuten skattefordran', 'UppskjutenSkattefordran'),
    post('Andra långfristiga fordringar', 'AndraLangfristigaFordringar'),
    subtotal('Summa finansiella anläggningstillgångar', 'FinansiellaAnlaggningstillgangar', 'finansiellaAnlaggningstillgangar'),
  ),
  subtotal('Summa anläggningstillgångar', 'Anlaggningstillgangar', 'anlaggningstillgangar'),
  section('Omsättningstillgångar'),
  group(
    'varulager',
    subsection('Varulager m.m.'),
    post('Råvaror och förnödenheter', 'LagerRavarorFornodenheter'),
    post('Varor under tillverkning', 'LagerVarorUnderTillverkning'),
    // Färdiga varor (145x) and handelsvaror (146x) each on its own, as the
    // element list (rev 2026-08-31, sheet Balansräkning, rows 37-38) has
    // them for a company that splits the post; the combined post (row 39)
    // prints when toK3Presentation keeps it whole, in both years.
    post('Färdiga varor', 'LagerFardigaVaror'),
    post('Handelsvaror', 'LagerHandelsvaror'),
    post('Färdiga varor och handelsvaror', 'LagerFardigaVarorHandelsvaror'),
    post('Övriga lagertillgångar', 'OvrigaLagertillgangar'),
    post('Pågående arbete för annans räkning', 'PagaendeArbetenAnnansRakningOmsattningstillgangar'),
    post('Förskott till leverantörer', 'ForskottTillLeverantorer'),
    subtotal('Summa varulager m.m.', 'VarulagerMm', 'varulager'),
  ),
  subsection('Kortfristiga fordringar'),
  post('Kundfordringar', 'Kundfordringar'),
  post('Fordringar hos koncernföretag', 'FordringarKoncernforetagKortfristiga'),
  post('Fordringar hos intresseföretag och gemensamt styrda företag', 'FordringarIntresseforetagGemensamtStyrdaForetagKortfristiga'),
  post('Fordringar hos övriga företag som det finns ett ägarintresse i', 'FordringarOvrigaforetagAgarintresseKortfristiga'),
  post('Aktuell skattefordran', 'AktuellSkattefodran'),
  post('Övriga fordringar', 'OvrigaFordringarKortfristiga', { alwaysShow: true }),
  post('Upparbetad men ej fakturerad intäkt', 'UpparbetadEjFaktureradIntakt'),
  post('Förutbetalda kostnader och upplupna intäkter', 'ForutbetaldaKostnaderUpplupnaIntakter'),
  subtotal('Summa kortfristiga fordringar', 'KortfristigaFordringar', 'kortfristigaFordringar'),
  group(
    'kortfristigaPlaceringar',
    subsection('Kortfristiga placeringar'),
    post('Andelar i koncernföretag', 'AndelarKoncernforetagKortfristiga'),
    post('Övriga kortfristiga placeringar', 'OvrigaKortfristigaPlaceringar'),
    subtotal('Summa kortfristiga placeringar', 'KortfristigaPlaceringar', 'kortfristigaPlaceringar'),
  ),
  subsection('Kassa och bank'),
  post('Kassa och bank', 'KassaBankExklRedovisningsmedel', { alwaysShow: true }),
  post('Redovisningsmedel', 'Redovisningsmedel'),
  subtotal('Summa kassa och bank', 'KassaBank', 'kassaBank'),
  subtotal('Summa omsättningstillgångar', 'Omsattningstillgangar', 'omsattningstillgangar'),
  grandTotal('Summa tillgångar', 'Tillgangar', 'tillgangar'),
])

export const K3_BALANSRAKNING_EGET_KAPITAL_SKULDER: StatementNode[] = k3Rows([
  section('Eget kapital'),
  subsection('Bundet eget kapital'),
  post('Aktiekapital', 'Aktiekapital', { alwaysShow: true }),
  // Every row is the row heading of the K3 element list (rev 2026-08-31,
  // sheet Balansräkning), the K3 PDF's as well (statement-rows.ts): rows 68
  // and 76 here, 93 and 121 below, differ from the concepts' own labels.
  post('Pågående ny- och fondemission', 'EjRegistreratAktiekapital'),
  post('Bunden överkursfond', 'OverkursfondBunden'),
  post('Uppskrivningsfond', 'Uppskrivningsfond'),
  post('Reservfond', 'Reservfond'),
  post('Fond för utvecklingsutgifter', 'FondUtvecklingsutgifter'),
  subtotal('Summa bundet eget kapital', 'BundetEgetKapital', 'bundetEgetKapital'),
  subsection('Fritt eget kapital'),
  post('Fri överkursfond', 'Overkursfond'),
  post('Fond för verkligt värde', 'FondVerkligtVarde'),
  post('Balanserat resultat', 'BalanseratResultat', { alwaysShow: true }),
  post('Årets resultat', 'AretsResultatEgetKapital', { alwaysShow: true }),
  subtotal('Summa fritt eget kapital', 'FrittEgetKapital', 'frittEgetKapital'),
  subtotal('Summa eget kapital', 'EgetKapital', 'egetKapital'),
  group(
    'obeskattadeReserver',
    section('Obeskattade reserver'),
    post('Periodiseringsfonder', 'Periodiseringsfonder'),
    post('Ackumulerade överavskrivningar', 'AckumuleradeOveravskrivningar'),
    post('Ersättningsfonder', 'Ersattningsfonder'),
    post('Andra obeskattade reserver', 'AndraObeskattadeReserver'),
    subtotal('Summa obeskattade reserver', 'ObeskattadeReserver', 'obeskattadeReserver'),
  ),
  group(
    'avsattningar',
    section('Avsättningar'),
    // Avsättningar för pensioner och liknande förpliktelser is one post of
    // ÅRL bilaga 1 (C 1): the form sums its two rows (rows 89-92).
    group(
      'avsattningarPensioner',
      subsection('Avsättningar för pensioner och liknande förpliktelser'),
      post('Avsättningar för pensioner och liknande förpliktelser enligt tryggandelagen', 'AvsattningarPensionerLiknandeForpliktelserEnligtLag'),
      post('Övriga avsättningar för pensioner och liknande förpliktelser', 'OvrigaAvsattningarPensionerLiknandeForpliktelser'),
      subtotal('Summa avsättningar för pensioner och liknande förpliktelser', 'AvsattningarPensionerLiknandeForpliktelser', 'avsattningarPensioner'),
    ),
    post('Uppskjuten skatteskuld', 'UppskjutenSkatteskuld'),
    post('Avsättningar för övriga skatter', 'AvsattningarOvrigSkatt'),
    post('Övriga avsättningar', 'OvrigaAvsattningar'),
    subtotal('Summa avsättningar', 'Avsattningar', 'avsattningar'),
  ),
  group(
    'langfristigaSkulder',
    section('Långfristiga skulder'),
    post('Obligationslån', 'Obligationslan'),
    // Skulder till kreditinstitut, one post of ÅRL bilaga 1 (D 2), summed
    // as rows 99-102 sum it; rows 110-113 the same for kortfristiga skulder.
    group(
      'skulderKreditinstitutLangfristiga',
      subsection('Skulder till kreditinstitut'),
      post('Checkräkningskredit', 'CheckrakningskreditLangfristig'),
      post('Övriga skulder till kreditinstitut', 'OvrigaLangfristigaSkulderKreditinstitut'),
      subtotal('Summa skulder till kreditinstitut', 'SkulderKreditinstitutLangfristiga', 'skulderKreditinstitutLangfristiga'),
    ),
    post('Skulder till koncernföretag', 'SkulderKoncernforetagLangfristiga'),
    post('Skulder till intresseföretag och gemensamt styrda företag', 'SkulderIntresseforetagGemensamtStyrdaForetagLangfristiga'),
    post('Skulder till övriga företag som det finns ett ägarintresse i', 'SkulderOvrigaForetagAgarintresseLangfristiga'),
    post('Övriga skulder', 'OvrigaLangfristigaSkulder'),
    subtotal('Summa långfristiga skulder', 'LangfristigaSkulder', 'langfristigaSkulder'),
  ),
  section('Kortfristiga skulder'),
  group(
    'skulderKreditinstitutKortfristiga',
    subsection('Skulder till kreditinstitut'),
    post('Checkräkningskredit', 'CheckrakningskreditKortfristig'),
    post('Övriga skulder till kreditinstitut', 'OvrigaKortfristigaSkulderKreditinstitut'),
    subtotal('Summa skulder till kreditinstitut', 'SkulderKreditinstitutKortfristiga', 'skulderKreditinstitutKortfristiga'),
  ),
  post('Förskott från kunder', 'ForskottFranKunder'),
  post('Pågående arbete för annans räkning', 'PagaendeArbetenAnnansRakningKortfristigaSkulder'),
  post('Leverantörsskulder', 'Leverantorsskulder', { alwaysShow: true }),
  post('Växelskulder', 'Vaxelskulder'),
  post('Skulder till koncernföretag', 'SkulderKoncernforetagKortfristiga'),
  post('Skulder till intresseföretag och gemensamt styrda företag', 'SkulderIntresseforetagGemensamtStyrdaForetagKortfristiga'),
  post('Skulder till övriga företag som det finns ett ägarintresse i', 'SkulderOvrigaForetagAgarintresseKortfristiga'),
  post('Aktuella skatteskulder', 'Skatteskulder'),
  post('Övriga skulder', 'OvrigaKortfristigaSkulder', { alwaysShow: true }),
  post('Fakturerad men ej upparbetad intäkt', 'FaktureradEjUpparbetadIntakt'),
  post('Upplupna kostnader och förutbetalda intäkter', 'UpplupnaKostnaderForutbetaldaIntakter'),
  subtotal('Summa kortfristiga skulder', 'KortfristigaSkulder', 'kortfristigaSkulder'),
  grandTotal('Summa eget kapital och skulder', 'EgetKapitalSkulder', 'egetKapitalSkulder'),
])

/** What an ekonomisk förening's equity does not hold: no shares, no överkursfond. */
const NOT_IN_A_FORENING = new Set(['EjRegistreratAktiekapital', 'OverkursfondBunden', 'Overkursfond', 'FondUtvecklingsutgifter'])

/**
 * The equity and liabilities list of an ekonomisk förening: medlemsinsatser
 * and förlagsinsatser each on their own under bundet eget kapital (ÅRL 3 kap.
 * 10 b §), in the place of the share capital.
 */
export function foreningEquityAndLiabilities(rows: readonly StatementNode[]): StatementNode[] {
  return rows.flatMap((row) => {
    if (row.kind !== 'post') return [row]
    if (row.concept === 'Aktiekapital') {
      return [post('Medlemsinsatser', 'Medlemsinsatser', { alwaysShow: true }), post('Förlagsinsatser', 'Forlagsinsatser')]
    }
    return NOT_IN_A_FORENING.has(row.concept) ? [] : [row]
  })
}

/**
 * The posts a group prints, by the total it shows (`showIf`), nested groups'
 * posts included: what the group's sum adds, read off the list that prints
 * it (toK3Presentation sums K3's own sums by it). Throws when the list has
 * no such group.
 */
export function groupPosts(rows: readonly StatementNode[], total: TotalKey): string[] {
  const posts = (nodes: readonly StatementNode[]): string[] =>
    nodes.flatMap((node) => (node.kind === 'group' ? posts(node.children) : node.kind === 'post' ? [node.concept] : []))
  const find = (nodes: readonly StatementNode[]): StatementNode[] | null => {
    for (const node of nodes) {
      if (node.kind !== 'group') continue
      if (node.showIf === total) return node.children
      const inner = find(node.children)
      if (inner) return inner
    }
    return null
  }
  const children = find(rows)
  if (!children) throw new Error(`groupPosts: no group shows ${total}`)
  return posts(children)
}

/** Every concept a row list tags, for registry checks in tests. */
export function statementConcepts(rows: readonly StatementNode[]): string[] {
  return rows.flatMap((row) =>
    row.kind === 'group' ? statementConcepts(row.children) : row.kind === 'heading' ? [] : [row.concept],
  )
}

/** Whether an amount is worth a row: non-zero in either year. */
function hasAmount(amount: ConceptAmount | undefined): boolean {
  return (amount?.current ?? 0) !== 0 || (amount?.previous ?? 0) !== 0
}

/** Whether a post among the rows, in a nested group too, has an amount. */
function anyPostHasAmount(rows: readonly StatementNode[], amounts: ConceptAmounts): boolean {
  return rows.some((row) =>
    row.kind === 'group' ? anyPostHasAmount(row.children, amounts) : row.kind === 'post' && hasAmount(amounts[row.concept]),
  )
}

const NO_AMOUNT: ConceptAmount = { current: 0, previous: null }

type HeadingNode = Extract<StatementNode, { kind: 'heading' }>
type PostNode = Extract<StatementNode, { kind: 'post' }>
type SumNode = Extract<StatementNode, { kind: 'sum' }>

/** A row a document prints, with its amount: no group left, no empty post. */
type PrintedRow = HeadingNode | ((PostNode | SumNode) & { amount: ConceptAmount })

/** What a row list prints for these amounts: the one reading of the hide rules. */
export function printedRows(
  rows: readonly StatementNode[],
  amounts: ConceptAmounts,
  totals: StatementTotals,
): PrintedRow[] {
  return rows.flatMap((row): PrintedRow[] => {
    if (row.kind === 'heading') return [row]
    if (row.kind === 'group') {
      const shown = totals[row.showIf]
      // Totals without K3's own sums (K3Subtotals: an input built from the K2
      // posts, or saved before them) print the group's posts as the
      // section's own, as the list printed them before: no post is lost.
      if (shown === undefined) return printedRows(row.children.filter((child) => child.kind === 'post'), amounts, totals)
      const prints = hasAmount(shown) || (row.everyRowWithAmount === true && anyPostHasAmount(row.children, amounts))
      return prints ? printedRows(row.children, amounts, totals) : []
    }
    // A K3 sum prints only in its group, which the totals carry.
    if (row.kind === 'sum') return [{ ...row, amount: totals[row.total] ?? NO_AMOUNT }]
    const amount = amounts[row.concept]
    return row.alwaysShow || hasAmount(amount) ? [{ ...row, amount: amount ?? NO_AMOUNT }] : []
  })
}

/**
 * Render a row list into table rows. With `notes` (the input's note
 * references) every row has the Not column, holding the numbers of the
 * notes on its line; without, the table has the three columns it printed
 * before the column existed.
 */
export function renderStatementRows(
  writer: FactWriter,
  rows: readonly StatementNode[],
  amounts: ConceptAmounts,
  totals: StatementTotals,
  ctx: { current: string; previous: string | null },
  notes?: NoteReferences,
): string[] {
  return printedRows(rows, amounts, totals).map((row) => {
    if (row.kind === 'heading') return sectionRow(row.label, row.level, notes ? 4 : 3)
    const shared = { displayMinus: row.displayMinus, alwaysShow: true, ...(notes ? { notes: notes[row.concept] ?? [] } : {}) }
    return row.kind === 'post'
      ? moneyRow(writer, row.label, row.concept, row.amount, ctx, { ...shared, indent: row.indent })
      : moneyRow(writer, row.label, row.concept, row.amount, ctx, { ...shared, rowClass: row.rowClass })
  })
}

/** Header row: title, the Not column when the statement has one, and the two column labels. */
export function statementHead(title: string, current: string, previous: string, opts: { notes?: boolean } = {}): string {
  return el(
    'tr',
    {},
    el('th', {}, escapeText(title)) +
      (opts.notes ? el('th', { class: 'num note' }, 'Not') : '') +
      el('th', { class: 'num' }, escapeText(current)) +
      el('th', { class: 'num' }, previous ? escapeText(previous) : ''),
  )
}

// ---- sums -----------------------------------------------------------------------

/** One row a sum adds: a post, or a sum printed above it (its figure is the reported total). */
export interface StatementSumRow {
  concept: string
  /** A sum's row: the total it prints. Absent for a post. */
  total?: TotalKey
  /** +1 when the row has the sum's balance (debit or credit), -1 when it has the other. */
  weight: 1 | -1
}

export interface StatementSum {
  label: string
  concept: string
  total: TotalKey
  rows: StatementSumRow[]
}

/**
 * What each sum of a row list adds up, read off the list itself: a
 * subtotal sums the rows of the heading it closes (the posts and the sums
 * printed under it), or, with no heading open, the sums above it since the
 * last one (Rörelseresultat sums the rörelseintäkter and rörelsekostnader);
 * the closing total sums whatever is still open. A row adds with the sign
 * its balance gives it against the sum's, as K2's calculation linkbase
 * weighs the same rows (a debit cost under a credit result subtracts).
 * The K3 forms have no calculation linkbase (Guide K3-taxonomier 2.1.3),
 * so this is what K3's sums are checked against (validate/k3-rules.ts).
 * Throws on a list shaped otherwise, or a row whose balance is unknown.
 */
export function statementSums(
  rows: readonly StatementNode[],
  balanceOf: (concept: string) => 'debit' | 'credit' | null,
): StatementSum[] {
  type Scope = { level: 'root' | HeadingNode['level']; rows: Array<Omit<StatementSumRow, 'weight'>> }
  type Leaf = Exclude<StatementNode, { kind: 'group' }>
  const flat = (nodes: readonly StatementNode[]): Leaf[] =>
    nodes.flatMap((node) => (node.kind === 'group' ? flat(node.children) : [node]))
  const balance = (concept: string): 'debit' | 'credit' => {
    const value = balanceOf(concept)
    if (!value) throw new Error(`statementSums: ${concept} has no debit or credit balance`)
    return value
  }
  const stack: Scope[] = [{ level: 'root', rows: [] }]
  const sums: StatementSum[] = []
  for (const node of flat(rows)) {
    const top = stack[stack.length - 1]
    if (node.kind === 'heading') {
      const opensIn = node.level === 'section' ? 'root' : 'section'
      if (top.level !== opensIn) throw new Error(`statementSums: "${node.label}" opens inside an open ${top.level}`)
      stack.push({ level: node.level, rows: [] })
      continue
    }
    if (node.kind === 'post') {
      top.rows.push({ concept: node.concept })
      continue
    }
    let added: Scope['rows']
    if (node.rowClass === 'total') {
      added = stack.flatMap((scope) => scope.rows)
      stack.splice(0, stack.length, { level: 'root', rows: [] })
    } else if (top.level === 'root') {
      added = top.rows
      top.rows = []
    } else {
      stack.pop()
      added = top.rows
    }
    if (added.length === 0) throw new Error(`statementSums: "${node.label}" has no rows to add`)
    const own = balance(node.concept)
    sums.push({
      label: node.label,
      concept: node.concept,
      total: node.total,
      rows: added.map((row) => ({ ...row, weight: balance(row.concept) === own ? 1 : -1 })),
    })
    stack[stack.length - 1].rows.push({ concept: node.concept, total: node.total })
  }
  return sums
}
