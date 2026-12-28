/**
 * BAS trial balance → K2 risbs concept amounts.
 *
 * Maps account-level closing balances (current + previous fiscal year) onto
 * the K2 AB `risbs` uppställningsform (full kostnadsslagsindelad RR + full
 * BR). Account ranges follow BAS 2025/2026 as shipped in
 * lib/bookkeeping/bas-data/ and are cross-checked against the INK2R mappings
 * in lib/reports/ink2/ink2-engine.ts (same ÅRL structure, coarser posts).
 *
 * Sign conventions: every produced amount is oriented to the concept's
 * natural balance: credit-balance concepts are positive when the underlying
 * accounts carry a net credit; debit concepts positive on net debit. The
 * document layer adds presentational minuses for cost rows and `sign="-"`
 * for genuinely deviating values (TA §2.10.6).
 */

import type { ConceptAmount, ConceptAmounts } from './types'
import { roundWhole } from './whole-kronor'
import type { EntityType } from '@/types'
import { equalOre, isZeroOre, roundOre, sumOre } from '@/lib/money'
import { isEntityType, supportsMemberCapital } from '@/lib/company/entity-type'
import { isAretsResultatAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import {
  SIGN_RECLASSIFICATION_RULES,
  type SignReclassificationId,
  type SignReclassificationRule,
} from '@/lib/reports/sign-reclassification'
import {
  AKTIVERAT_ARBETE_RANGES,
  NETTOOMSATTNING_RANGES,
  OVRIGA_RORELSEINTAKTER_RANGES,
} from '@/lib/reports/income-definitions'

export interface TrialBalanceRowLike {
  account_number: string
  account_name: string
  closing_debit: number
  closing_credit: number
  /**
   * The year's own activity on the account, opening balance excluded, as
   * generateTrialBalance returns it. Only the unclosed-year derivation reads
   * it, to tell a balance that was carried in and never touched from one
   * booked during the year. Absent means unknown, which is never read as
   * "untouched".
   */
  period_debit?: number
  period_credit?: number
}

/**
 * Per-year trial balance pair. The year-end closing entry (source_type
 * 'year_end') books the year's result through 8999 into 2099 (a closing from
 * an earlier version zeroed every class 3-8 account), so a single TB can
 * never serve both statements:
 *   - `full` (including the closing entry) carries the booked 2099 and the
 *     correct equity: it drives the BR concepts.
 *   - `preClosing` (generateTrialBalance with excludeFinalClosingEntry: true)
 *     still has the RR accounts open: it drives the RR concepts.
 * Mirrors how lib/reports' generateIncomeStatement/generateBalanceSheet split
 * the same source.
 */
export interface TrialBalancePair {
  full: TrialBalanceRowLike[]
  preClosing: TrialBalanceRowLike[]
}

interface Range {
  start: string
  end: string
}

interface PostMapping {
  concept: string
  /** Orientation of the produced amount. */
  balance: 'debit' | 'credit'
  ranges: Range[]
}

const r = (start: string, end: string): Range => ({ start, end })

/** RR: kostnadsslagsindelad (risbs), in uppställningsform order. */
export const K2_RR_MAPPINGS: PostMapping[] = [
  { concept: 'Nettoomsattning', balance: 'credit', ranges: [...NETTOOMSATTNING_RANGES] },
  {
    concept: 'ForandringLagerProdukterIArbeteFardigaVarorPagaendeArbetenAnnansRakning',
    balance: 'credit',
    // Lagerförändring for own production + pågående arbeten. Changes in
    // råvarulager (4910-4929) belong to RavarorFornodenheterKostnader and
    // handelsvaror (4960-4969) and värdepapper held as handelsvaror
    // (4980-4989) to HandelsvarorKostnader per K2 RR.
    ranges: [r('4930', '4959'), r('4970', '4979'), r('4990', '4999')],
  },
  { concept: 'AktiveratArbeteEgenRakning', balance: 'credit', ranges: [...AKTIVERAT_ARBETE_RANGES] },
  { concept: 'OvrigaRorelseintakter', balance: 'credit', ranges: [...OVRIGA_RORELSEINTAKTER_RANGES] },
  // Class 4 split as BAS 2026 (bas.se BAS_kontoplan_2026_v2) tags the groups:
  // 40 "Inköp av handelsvaror", 42 "Sålda handelsvaror VMB" and 498x
  // "(Handelsvaror)" are handelsvaror; 43-48 carry "(Råvaror och
  // förnödenheter)", 46 tjänster, underentreprenader och legoarbeten included.
  {
    concept: 'RavarorFornodenheterKostnader',
    balance: 'debit',
    ranges: [r('4300', '4899'), r('4910', '4929')],
  },
  {
    concept: 'HandelsvarorKostnader',
    balance: 'debit',
    ranges: [r('4000', '4299'), r('4960', '4969'), r('4980', '4989')],
  },
  { concept: 'OvrigaExternaKostnader', balance: 'debit', ranges: [r('5000', '6999')] },
  { concept: 'Personalkostnader', balance: 'debit', ranges: [r('7000', '7699')] },
  {
    concept: 'AvskrivningarNedskrivningarMateriellaImmateriellaAnlaggningstillgangar',
    balance: 'debit',
    // 7710-7733 are nedskrivningar of anläggningstillgångar and 7760-7789
    // their återföringar (credit-normal, netted within the line); only
    // 774x/779x concern omsättningstillgångar. Intervals follow the official
    // BAS kopplingstabell for INK2R 3.9/3.10 (fältkod 7515: 7700-7739,
    // 7750-7789, 7800-7899; fältkod 7516: 774x, 779x).
    ranges: [r('7700', '7739'), r('7750', '7789'), r('7800', '7899')],
  },
  {
    concept: 'NedskrivningarOmsattningstillgangarUtoverNormalaNedskrivningar',
    balance: 'debit',
    ranges: [r('7740', '7749'), r('7790', '7799')],
  },
  { concept: 'OvrigaRorelsekostnader', balance: 'debit', ranges: [r('7900', '7999')] },
  // Finansiella poster follow the BAS kopplingstabell for INK2R 3.12-3.18
  // (fältkoder 7414, 7415, 7423, 7416, 7417, 7521, 7522), the same ÅRL rows.
  // The "resultat från ..." concepts are "exklusive nedskrivningar" in the
  // taxonomy: every x070-x089 nedskrivning/återföring account belongs to
  // NedskrivningarFinansiellaAnlaggningstillgangarKortfristigaPlaceringar.
  // 82xx is "andra företag" (övriga finansiella anläggningstillgångar); the
  // ägarintresse row only draws the four 81xx ägarintresse accounts.
  {
    concept: 'ResultatAndelarKoncernforetag',
    balance: 'credit',
    ranges: [r('8000', '8069'), r('8090', '8099')],
  },
  {
    concept: 'ResultatAndelarIntresseforetagGemensamtStyrda',
    balance: 'credit',
    ranges: [
      r('8100', '8112'),
      r('8114', '8117'),
      r('8119', '8122'),
      r('8124', '8132'),
      r('8134', '8169'),
      r('8190', '8199'),
    ],
  },
  {
    concept: 'ResultatOvrigaforetagAgarintresse',
    balance: 'credit',
    ranges: [r('8113', '8113'), r('8118', '8118'), r('8123', '8123'), r('8133', '8133')],
  },
  {
    concept: 'ResultatOvrigaFinansiellaAnlaggningstillgangar',
    balance: 'credit',
    ranges: [r('8200', '8269'), r('8290', '8299')],
  },
  {
    concept: 'OvrigaRanteintakterLiknandeResultatposter',
    balance: 'credit',
    ranges: [r('8300', '8369'), r('8390', '8399')],
  },
  {
    concept: 'NedskrivningarFinansiellaAnlaggningstillgangarKortfristigaPlaceringar',
    balance: 'debit',
    ranges: [
      r('8070', '8089'),
      r('8170', '8189'),
      r('8270', '8289'),
      r('8370', '8389'),
      // 85xx is not a BAS range; kept so custom 85xx accounts keep their row.
      r('8500', '8599'),
    ],
  },
  {
    concept: 'RantekostnaderLiknandeResultatposter',
    balance: 'debit',
    ranges: [r('8400', '8499')],
  },
  { concept: 'ErhallnaKoncernbidrag', balance: 'credit', ranges: [r('8820', '8829')] },
  { concept: 'LamnadeKoncernbidrag', balance: 'debit', ranges: [r('8830', '8839')] },
  { concept: 'ForandringPeriodiseringsfond', balance: 'credit', ranges: [r('8810', '8819')] },
  { concept: 'ForandringOveravskrivningar', balance: 'credit', ranges: [r('8850', '8859')] },
  {
    concept: 'OvrigaBokslutsdispositioner',
    balance: 'credit',
    ranges: [r('8840', '8849'), r('8860', '8899')],
  },
  { concept: 'SkattAretsResultat', balance: 'debit', ranges: [r('8900', '8949')] },
  { concept: 'OvrigaSkatter', balance: 'debit', ranges: [r('8950', '8989')] },
]

/** BR: full balansräkning (risbs), in uppställningsform order. */
export const K2_BR_MAPPINGS: PostMapping[] = [
  { concept: 'TecknatEjInbetaltKapital', balance: 'debit', ranges: [r('1690', '1699')] },
  // Immateriella anläggningstillgångar
  {
    concept: 'KoncessionerPatentLicenserVarumarkenLiknandeRattigheter',
    balance: 'debit',
    ranges: [r('1000', '1059'), r('1090', '1099')],
  },
  { concept: 'HyresratterLiknandeRattigheter', balance: 'debit', ranges: [r('1060', '1069')] },
  { concept: 'Goodwill', balance: 'debit', ranges: [r('1070', '1079')] },
  {
    concept: 'ForskottImmateriellaAnlaggningstillgangar',
    balance: 'debit',
    ranges: [r('1080', '1089')],
  },
  // Materiella anläggningstillgångar
  {
    concept: 'ByggnaderMark',
    balance: 'debit',
    ranges: [r('1100', '1119'), r('1130', '1179'), r('1190', '1199')],
  },
  {
    concept: 'MaskinerAndraTekniskaAnlaggningar',
    balance: 'debit',
    ranges: [r('1210', '1219')],
  },
  {
    concept: 'InventarierVerktygInstallationer',
    balance: 'debit',
    ranges: [r('1220', '1279')],
  },
  {
    concept: 'ForbattringsutgifterAnnansFastighet',
    balance: 'debit',
    ranges: [r('1120', '1129')],
  },
  {
    concept: 'OvrigaMateriellaAnlaggningstillgangar',
    balance: 'debit',
    ranges: [r('1290', '1299')],
  },
  {
    concept: 'PagaendeNyanlaggningarForskottMateriellaAnlaggningstillgangar',
    balance: 'debit',
    ranges: [r('1180', '1189'), r('1280', '1289')],
  },
  // Finansiella anläggningstillgångar
  { concept: 'AndelarKoncernforetag', balance: 'debit', ranges: [r('1310', '1319')] },
  {
    concept: 'FordringarKoncernforetagLangfristiga',
    balance: 'debit',
    ranges: [r('1320', '1329')],
  },
  {
    concept: 'AndelarIntresseforetagGemensamtStyrdaForetag',
    balance: 'debit',
    ranges: [r('1330', '1335'), r('1338', '1339')],
  },
  {
    concept: 'FordringarIntresseforetagGemensamtStyrdaForetagLangfristiga',
    balance: 'debit',
    ranges: [r('1340', '1345'), r('1348', '1349')],
  },
  { concept: 'AgarintressenOvrigaForetag', balance: 'debit', ranges: [r('1336', '1337')] },
  {
    concept: 'FordringarOvrigaForetagAgarintresseLangfristiga',
    balance: 'debit',
    ranges: [r('1346', '1347')],
  },
  { concept: 'AndraLangfristigaVardepappersinnehav', balance: 'debit', ranges: [r('1350', '1359')] },
  { concept: 'LanDelagareNarstaende', balance: 'debit', ranges: [r('1360', '1369')] },
  {
    // 138x is BAS "Andra långfristiga fordringar" (reversfordringar,
    // depositioner, kapitalförsäkring, kontraktsfordringar, 1389 its
    // nedskrivningar). K2 kapitel 11 lists "värde av kapitalförsäkring" under
    // the post Andra långfristiga fordringar, and INK2R 2.12 (SRU 7235) takes
    // 137x and 138x together. It used to land in AndraLangfristigaVardepappersinnehav.
    concept: 'AndraLangfristigaFordringar',
    balance: 'debit',
    ranges: [r('1370', '1379'), r('1380', '1389'), r('1390', '1399')],
  },
  // Varulager m.m.
  { concept: 'LagerRavarorFornodenheter', balance: 'debit', ranges: [r('1400', '1439')] },
  { concept: 'LagerVarorUnderTillverkning', balance: 'debit', ranges: [r('1440', '1449')] },
  { concept: 'LagerFardigaVarorHandelsvaror', balance: 'debit', ranges: [r('1450', '1469')] },
  {
    concept: 'PagaendeArbetenAnnansRakningOmsattningstillgangar',
    balance: 'debit',
    ranges: [r('1470', '1479')],
  },
  { concept: 'ForskottTillLeverantorer', balance: 'debit', ranges: [r('1480', '1489')] },
  { concept: 'OvrigaLagertillgangar', balance: 'debit', ranges: [r('1490', '1499')] },
  // Kortfristiga fordringar
  {
    concept: 'Kundfordringar',
    balance: 'debit',
    ranges: [r('1500', '1559'), r('1590', '1599')],
  },
  {
    concept: 'FordringarKoncernforetagKortfristiga',
    balance: 'debit',
    ranges: [r('1560', '1569'), r('1660', '1669')],
  },
  {
    concept: 'FordringarIntresseforetagGemensamtStyrdaForetagKortfristiga',
    balance: 'debit',
    ranges: [r('1570', '1572'), r('1670', '1672')],
  },
  {
    concept: 'FordringarOvrigaforetagAgarintresseKortfristiga',
    balance: 'debit',
    ranges: [r('1573', '1579'), r('1673', '1679')],
  },
  {
    concept: 'OvrigaFordringarKortfristiga',
    balance: 'debit',
    ranges: [r('1580', '1589'), r('1600', '1619'), r('1630', '1659'), r('1680', '1689')],
  },
  { concept: 'UpparbetadEjFaktureradIntakt', balance: 'debit', ranges: [r('1620', '1629')] },
  {
    concept: 'ForutbetaldaKostnaderUpplupnaIntakter',
    balance: 'debit',
    ranges: [r('1700', '1799')],
  },
  // Kortfristiga placeringar
  {
    concept: 'AndelarKoncernforetagKortfristiga',
    balance: 'debit',
    ranges: [r('1860', '1869')],
  },
  {
    concept: 'OvrigaKortfristigaPlaceringar',
    balance: 'debit',
    ranges: [r('1800', '1859'), r('1870', '1899')],
  },
  // Kassa och bank
  { concept: 'KassaBankExklRedovisningsmedel', balance: 'debit', ranges: [r('1900', '1989')] },
  { concept: 'Redovisningsmedel', balance: 'debit', ranges: [r('1990', '1999')] },
  // Eget kapital
  { concept: 'Aktiekapital', balance: 'credit', ranges: [r('2080', '2081')] },
  { concept: 'EjRegistreratAktiekapital', balance: 'credit', ranges: [r('2082', '2082')] },
  { concept: 'OverkursfondBunden', balance: 'credit', ranges: [r('2087', '2087')] },
  { concept: 'Uppskrivningsfond', balance: 'credit', ranges: [r('2085', '2085')] },
  // 2083/2084 (medlems-/förlagsinsatser) and 2088/2089 (övriga bundna fonder)
  // lack own risbs posts for AB: closest bundet-EK post is Reservfond; the
  // mapper flags them for review when present.
  {
    concept: 'Reservfond',
    balance: 'credit',
    ranges: [r('2083', '2084'), r('2086', '2086'), r('2088', '2089')],
  },
  { concept: 'Overkursfond', balance: 'credit', ranges: [r('2097', '2097')] },
  {
    concept: 'BalanseratResultat',
    balance: 'credit',
    ranges: [r('2090', '2096'), r('2098', '2098')],
  },
  { concept: 'AretsResultatEgetKapital', balance: 'credit', ranges: [r('2099', '2099')] },
  // Obeskattade reserver
  // 213x is BAS "Periodiseringsfond 20xx: nr 2", a second fund of a tax
  // year: INK2R 2.29 (SRU 7321) takes 211x-213x together.
  { concept: 'Periodiseringsfonder', balance: 'credit', ranges: [r('2100', '2139')] },
  { concept: 'AckumuleradeOveravskrivningar', balance: 'credit', ranges: [r('2150', '2159')] },
  {
    concept: 'OvrigaObeskattadeReserver',
    balance: 'credit',
    ranges: [r('2140', '2149'), r('2160', '2199')],
  },
  // Avsättningar
  {
    concept: 'AvsattningarPensionerLiknandeForpliktelserEnligtLag',
    balance: 'credit',
    ranges: [r('2210', '2219')],
  },
  // 2220 is BAS "Avsättningar för garantier" and 2230 "Övriga avsättningar
  // för pensioner och liknande förpliktelser": INK2R 2.33 (SRU 7332) takes
  // 223x, 2.34 (SRU 7333) takes 2220-2229 and 2240-2299.
  {
    concept: 'OvrigaAvsattningarPensionerLiknandeForpliktelser',
    balance: 'credit',
    ranges: [r('2230', '2239')],
  },
  {
    concept: 'OvrigaAvsattningar',
    balance: 'credit',
    ranges: [r('2220', '2229'), r('2240', '2299')],
  },
  // Långfristiga skulder
  { concept: 'Obligationslan', balance: 'credit', ranges: [r('2300', '2329')] },
  { concept: 'CheckrakningskreditLangfristig', balance: 'credit', ranges: [r('2330', '2339')] },
  {
    concept: 'OvrigaLangfristigaSkulderKreditinstitut',
    balance: 'credit',
    ranges: [r('2340', '2359')],
  },
  { concept: 'SkulderKoncernforetagLangfristiga', balance: 'credit', ranges: [r('2360', '2369')] },
  {
    concept: 'SkulderIntresseforetagGemensamtStyrdaForetagLangfristiga',
    balance: 'credit',
    ranges: [r('2370', '2372')],
  },
  {
    concept: 'SkulderOvrigaForetagAgarintresseLangfristiga',
    balance: 'credit',
    ranges: [r('2373', '2379')],
  },
  { concept: 'OvrigaLangfristigaSkulder', balance: 'credit', ranges: [r('2380', '2399')] },
  // Kortfristiga skulder: ranges per BAS 2025/2026 as shipped in
  // lib/bookkeeping/bas-data/class-2-equity-liabilities.ts (2410 = andra
  // kortfristiga låneskulder, 2420 = förskott från kunder, 2430 = pågående
  // arbeten, 2450 = fakturerad ej upparbetad, 2460 = koncern, 2470 =
  // intresse/gem styrda/ägarintresse, 2480 = kontokredit, 2492 = växelskulder,
  // 2860 = koncern, 2870 = intresse/gem styrda/ägarintresse).
  { concept: 'ForskottFranKunder', balance: 'credit', ranges: [r('2420', '2429')] },
  { concept: 'CheckrakningskreditKortfristig', balance: 'credit', ranges: [r('2480', '2489')] },
  {
    concept: 'OvrigaKortfristigaSkulderKreditinstitut',
    balance: 'credit',
    ranges: [r('2410', '2419')],
  },
  {
    concept: 'PagaendeArbetenAnnansRakningKortfristigaSkulder',
    balance: 'credit',
    ranges: [r('2430', '2439')],
  },
  { concept: 'FaktureradEjUpparbetadIntakt', balance: 'credit', ranges: [r('2450', '2459')] },
  { concept: 'Leverantorsskulder', balance: 'credit', ranges: [r('2440', '2449')] },
  { concept: 'Vaxelskulder', balance: 'credit', ranges: [r('2492', '2492')] },
  // 286x-287x (kortfristiga skulder till koncern-, intresse- och
  // ägarintresseföretag) mirror 246x-247x, as 166x-167x mirror 156x-157x on
  // the receivable side.
  {
    concept: 'SkulderKoncernforetagKortfristiga',
    balance: 'credit',
    ranges: [r('2460', '2469'), r('2860', '2869')],
  },
  {
    concept: 'SkulderIntresseforetagGemensamtStyrdaForetagKortfristiga',
    balance: 'credit',
    ranges: [r('2470', '2472'), r('2870', '2872')],
  },
  {
    concept: 'SkulderOvrigaForetagAgarintresseKortfristiga',
    balance: 'credit',
    ranges: [r('2473', '2479'), r('2873', '2879')],
  },
  { concept: 'Skatteskulder', balance: 'credit', ranges: [r('2500', '2599')] },
  {
    concept: 'OvrigaKortfristigaSkulder',
    balance: 'credit',
    ranges: [
      r('2400', '2409'),
      r('2490', '2491'),
      r('2493', '2499'),
      r('2600', '2859'),
      r('2880', '2899'),
    ],
  },
  {
    concept: 'UpplupnaKostnaderForutbetaldaIntakter',
    balance: 'credit',
    ranges: [r('2900', '2999')],
  },
]

/**
 * The BR posts each subtotal adds up, in uppställningsform order. This is the
 * one definition of which post belongs under which heading: computeTotals
 * sums exactly these lists for the årsredovisning, and the Balansrapport
 * groups its accounts by them (k2BrSectionForAccount), so the two reports
 * cannot place an account differently. Both equity tables share it: the
 * förening posts (Medlemsinsatser, Forlagsinsatser) sit in bundet eget
 * kapital next to the aktiebolag ones.
 */
const BR_SECTION_CONCEPTS = {
  tecknatEjInbetaltKapital: ['TecknatEjInbetaltKapital'],
  immateriellaAnlaggningstillgangar: [
    'KoncessionerPatentLicenserVarumarkenLiknandeRattigheter',
    'HyresratterLiknandeRattigheter',
    'Goodwill',
    'ForskottImmateriellaAnlaggningstillgangar',
  ],
  materiellaAnlaggningstillgangar: [
    'ByggnaderMark',
    'MaskinerAndraTekniskaAnlaggningar',
    'InventarierVerktygInstallationer',
    'ForbattringsutgifterAnnansFastighet',
    'OvrigaMateriellaAnlaggningstillgangar',
    'PagaendeNyanlaggningarForskottMateriellaAnlaggningstillgangar',
  ],
  finansiellaAnlaggningstillgangar: [
    'AndelarKoncernforetag',
    'FordringarKoncernforetagLangfristiga',
    'AndelarIntresseforetagGemensamtStyrdaForetag',
    'FordringarIntresseforetagGemensamtStyrdaForetagLangfristiga',
    'AgarintressenOvrigaForetag',
    'FordringarOvrigaForetagAgarintresseLangfristiga',
    'AndraLangfristigaVardepappersinnehav',
    'LanDelagareNarstaende',
    'AndraLangfristigaFordringar',
  ],
  varulager: [
    'LagerRavarorFornodenheter',
    'LagerVarorUnderTillverkning',
    'LagerFardigaVarorHandelsvaror',
    'PagaendeArbetenAnnansRakningOmsattningstillgangar',
    'ForskottTillLeverantorer',
    'OvrigaLagertillgangar',
  ],
  kortfristigaFordringar: [
    'Kundfordringar',
    'FordringarKoncernforetagKortfristiga',
    'FordringarIntresseforetagGemensamtStyrdaForetagKortfristiga',
    'FordringarOvrigaforetagAgarintresseKortfristiga',
    'OvrigaFordringarKortfristiga',
    'UpparbetadEjFaktureradIntakt',
    'ForutbetaldaKostnaderUpplupnaIntakter',
  ],
  kortfristigaPlaceringar: ['AndelarKoncernforetagKortfristiga', 'OvrigaKortfristigaPlaceringar'],
  kassaBank: ['KassaBankExklRedovisningsmedel', 'Redovisningsmedel'],
  bundetEgetKapital: [
    'Aktiekapital',
    'EjRegistreratAktiekapital',
    'Medlemsinsatser',
    'Forlagsinsatser',
    'OverkursfondBunden',
    'Uppskrivningsfond',
    'Reservfond',
  ],
  frittEgetKapital: ['Overkursfond', 'BalanseratResultat', 'AretsResultatEgetKapital'],
  obeskattadeReserver: [
    'Periodiseringsfonder',
    'AckumuleradeOveravskrivningar',
    'OvrigaObeskattadeReserver',
  ],
  avsattningar: [
    'AvsattningarPensionerLiknandeForpliktelserEnligtLag',
    'OvrigaAvsattningarPensionerLiknandeForpliktelser',
    'OvrigaAvsattningar',
  ],
  langfristigaSkulder: [
    'Obligationslan',
    'CheckrakningskreditLangfristig',
    'OvrigaLangfristigaSkulderKreditinstitut',
    'SkulderKoncernforetagLangfristiga',
    'SkulderIntresseforetagGemensamtStyrdaForetagLangfristiga',
    'SkulderOvrigaForetagAgarintresseLangfristiga',
    'OvrigaLangfristigaSkulder',
  ],
  kortfristigaSkulder: [
    'ForskottFranKunder',
    'CheckrakningskreditKortfristig',
    'OvrigaKortfristigaSkulderKreditinstitut',
    'PagaendeArbetenAnnansRakningKortfristigaSkulder',
    'FaktureradEjUpparbetadIntakt',
    'Leverantorsskulder',
    'Vaxelskulder',
    'SkulderKoncernforetagKortfristiga',
    'SkulderIntresseforetagGemensamtStyrdaForetagKortfristiga',
    'SkulderOvrigaForetagAgarintresseKortfristiga',
    'Skatteskulder',
    'OvrigaKortfristigaSkulder',
    'UpplupnaKostnaderForutbetaldaIntakter',
  ],
} as const satisfies Record<string, readonly string[]>

/** A BR section that holds posts, and so accounts, directly. */
export type K2BrSectionKey = keyof typeof BR_SECTION_CONCEPTS

export interface K2BrSection {
  key: K2BrSectionKey
  label: string
  concepts: readonly string[]
}

/** A heading whose total is the sum of its sections (Anläggningstillgångar, Eget kapital). */
export interface K2BrHeading {
  key: 'anlaggningstillgangar' | 'omsattningstillgangar' | 'egetKapital'
  label: string
  sections: readonly K2BrSection[]
}

const section = (key: K2BrSectionKey, label: string): K2BrSection => ({
  key,
  label,
  concepts: BR_SECTION_CONCEPTS[key],
})

/**
 * The BR headings (ÅRL bilaga 1, K2 risbs) over the sections above, in
 * uppställningsform order. The labels are the headings the årsredovisning
 * prints (buildBrRows in lib/bokslut/arsredovisning/statement-rows.ts, pinned
 * by a test); "Tecknat men ej inbetalt kapital" is a post of its own above
 * Anläggningstillgångar.
 */
export const K2_BR_LAYOUT: {
  assets: ReadonlyArray<K2BrSection | K2BrHeading>
  equityLiabilities: ReadonlyArray<K2BrSection | K2BrHeading>
} = {
  assets: [
    section('tecknatEjInbetaltKapital', 'Tecknat men ej inbetalt kapital'),
    {
      key: 'anlaggningstillgangar',
      label: 'Anläggningstillgångar',
      sections: [
        section('immateriellaAnlaggningstillgangar', 'Immateriella anläggningstillgångar'),
        section('materiellaAnlaggningstillgangar', 'Materiella anläggningstillgångar'),
        section('finansiellaAnlaggningstillgangar', 'Finansiella anläggningstillgångar'),
      ],
    },
    {
      key: 'omsattningstillgangar',
      label: 'Omsättningstillgångar',
      sections: [
        section('varulager', 'Varulager m.m.'),
        section('kortfristigaFordringar', 'Kortfristiga fordringar'),
        section('kortfristigaPlaceringar', 'Kortfristiga placeringar'),
        section('kassaBank', 'Kassa och bank'),
      ],
    },
  ],
  equityLiabilities: [
    {
      key: 'egetKapital',
      label: 'Eget kapital',
      sections: [
        section('bundetEgetKapital', 'Bundet eget kapital'),
        section('frittEgetKapital', 'Fritt eget kapital'),
      ],
    },
    section('obeskattadeReserver', 'Obeskattade reserver'),
    section('avsattningar', 'Avsättningar'),
    section('langfristigaSkulder', 'Långfristiga skulder'),
    section('kortfristigaSkulder', 'Kortfristiga skulder'),
  ],
}

const BR_SECTION_BY_CONCEPT: ReadonlyMap<string, K2BrSectionKey> = new Map(
  (Object.keys(BR_SECTION_CONCEPTS) as K2BrSectionKey[]).flatMap((key) =>
    BR_SECTION_CONCEPTS[key].map((concept) => [concept, key] as const),
  ),
)

/** Accounts that map to a "nearest" post and deserve a manual-review nudge. */
const RECLASSIFIED_ACCOUNTS: Record<string, string> = {
  '2083': 'Medlemsinsatser (2083) redovisas under Reservfond: granska klassificeringen.',
  '2084': 'Förlagsinsatser (2084) redovisas under Reservfond: granska klassificeringen.',
  '2088': 'Fond för yttre underhåll (2088) redovisas under Reservfond: granska klassificeringen.',
  '2089': 'Fond för utvecklingsutgifter (2089) redovisas under Reservfond: granska klassificeringen (K2 tillåter inte aktivering av egenupparbetade utgifter).',
}

/**
 * K2 BR posts each shared sign-reclassification rule moves between. The rules
 * themselves (ranges, mode, warning) live in lib/reports/sign-reclassification
 * .ts so INK2R presents the same balance sheet as the årsredovisning. Only the
 * post names are K2-specific; the arithmetic below stays öre-exact here. The
 * K3 statements read it to know which post holds an account's balance
 * (lib/bokslut/arsredovisning/k3-presentation.ts).
 */
export const SIGN_RECLASSIFICATION_POSTS: Record<
  SignReclassificationId,
  { sourceConcept: string; targetConcept: string }
> = {
  tax_account_credit_to_liability: {
    sourceConcept: 'OvrigaFordringarKortfristiga',
    targetConcept: 'Skatteskulder',
  },
  tax_liability_debit_to_receivable: {
    sourceConcept: 'Skatteskulder',
    targetConcept: 'OvrigaFordringarKortfristiga',
  },
  vat_liability_debit_to_receivable: {
    sourceConcept: 'OvrigaKortfristigaSkulder',
    targetConcept: 'OvrigaFordringarKortfristiga',
  },
}

/**
 * Legal forms with their own K2 equity presentation. An aktiebolag shows
 * share capital; an ekonomisk förening shows medlemsinsatser and
 * förlagsinsatser as separate posts under bundet eget kapital (ÅRL 3 kap.
 * 10 b §). Every other form renders with the aktiebolag layout and the
 * reclassification warnings.
 */
export type K2LegalForm = 'aktiebolag' | 'ekonomisk_forening'

export interface K2MappingOptions {
  legalForm?: K2LegalForm
  /**
   * The pair mapped as `current` is an earlier fiscal year shown as history
   * (the flerårsöversikt maps each prior year on its own, with no comparison
   * year). It gets the comparison year's treatment: a result that never left
   * the result accounts is derived (deriveUnclosedYearResult) instead of
   * being left out of that year's equity.
   */
  currentIsPriorYear?: boolean
  /**
   * The current year has no closing entry yet: its result still sits on the
   * result accounts. Årets resultat is then derived for the current year as
   * for a comparison year, so a preview before the close shows a balance
   * sheet that ties, with the result as the books stand. No notice is added:
   * the result says so (`currentYearDerived`) and the caller decides what it
   * may be used for (the årsredovisning's AR-YEAR-NOT-CLOSED, the iXBRL
   * preflight's ACC-2099).
   */
  currentYearOpen?: boolean
  /**
   * The comparison year's figures the user stated for its posts, by K2
   * concept, in whole kronor and in the concept's own orientation (cost posts
   * positive): the column then prints these instead of the books for those
   * posts, and every sum is computed from them
   * (lib/bokslut/arsredovisning/comparison-figures.ts). Ignored without a
   * comparison year. The books' checks of the comparison year are not made
   * on a stated column: completeness checks what it prints.
   */
  statedPrevious?: Readonly<Record<string, number>>
}

/**
 * The aktiebolag table folds 2083/2084 into Reservfond (with a warning); an
 * ekonomisk förening carries them as their own posts and warns about share
 * capital instead, which it cannot have (EFL 1 kap.).
 */
const AKTIEBOLAG_ONLY_EQUITY_CONCEPTS = new Set([
  'Aktiekapital',
  'EjRegistreratAktiekapital',
  'OverkursfondBunden',
  'Overkursfond',
])

export const K2_BR_MAPPINGS_EKONOMISK_FORENING: PostMapping[] = K2_BR_MAPPINGS.flatMap(
  (mapping) => {
    // Share capital and överkursfond do not exist in a förening; a balance
    // there is reported by the unmapped sweep and the targeted warning below.
    if (AKTIEBOLAG_ONLY_EQUITY_CONCEPTS.has(mapping.concept)) return []
    if (mapping.concept !== 'Reservfond') return [mapping]
    return [
      // 2087 is "Insatsemission" for an ekonomisk förening in BAS: insatser
      // credited through insatsemission are medlemsinsatser (ÅRL 3 kap. 10 b §).
      { concept: 'Medlemsinsatser', balance: 'credit', ranges: [r('2083', '2083'), r('2087', '2087')] },
      { concept: 'Forlagsinsatser', balance: 'credit', ranges: [r('2084', '2084')] },
      { ...mapping, ranges: [r('2086', '2086'), r('2088', '2089')] },
    ]
  },
)

/** The balansräkning posts of each equity table. A third table does not compile until it is listed. */
const BR_MAPPINGS_BY_TABLE: Readonly<Record<K2LegalForm, PostMapping[]>> = {
  aktiebolag: K2_BR_MAPPINGS,
  ekonomisk_forening: K2_BR_MAPPINGS_EKONOMISK_FORENING,
}

/** The balansräkning posts of the equity table `legalForm` names. */
export function k2BrMappingsFor(legalForm: K2LegalForm): PostMapping[] {
  return BR_MAPPINGS_BY_TABLE[legalForm]
}

/**
 * The equity table a company's årsredovisning is mapped with: member capital
 * (medlemsinsatser, förlagsinsatser) or share capital. A form that prepares
 * no årsredovisning gets the share-capital table, whose asset and liability
 * posts every table shares.
 */
export function k2LegalFormFor(entityType: EntityType): K2LegalForm {
  return supportsMemberCapital(entityType) ? 'ekonomisk_forening' : 'aktiebolag'
}

/**
 * k2LegalFormFor over the entity_type the annual report carries, which is
 * 'unknown' for a company whose form is not set: that company is mapped with
 * the share-capital table, as every form without member capital is. Every
 * mapping of one report (the statements, each flerårsöversikt year, the
 * iXBRL input and its cross-check) reads its table here, so they cannot
 * disagree.
 */
export function k2LegalFormOf(entityType: string): K2LegalForm {
  return isEntityType(entityType) ? k2LegalFormFor(entityType) : 'aktiebolag'
}

/**
 * The BR section an account's balance is reported under in the
 * årsredovisning, read from the same ranges and subtotal lists that drive
 * mapTrialBalancesToK2. Null when no post covers the account: the mapper
 * reports such a balance as missing from the årsredovisning.
 *
 * By BAS range only. The statutory sign reclassifications (a credit 1630 to
 * Skatteskulder) are a presentation of the post's total, not of the account,
 * and an account-oriented report keeps the account where it was booked.
 */
export function k2BrSectionForAccount(
  accountNumber: string,
  legalForm: K2LegalForm,
): K2BrSectionKey | null {
  const post = k2BrPostForAccount(accountNumber, legalForm)
  return post ? (BR_SECTION_BY_CONCEPT.get(post) ?? null) : null
}

/**
 * The balance sheet post (K2 concept) a BAS account is presented in, by BAS
 * range only, as k2BrSectionForAccount. Null when no post covers the account.
 */
export function k2BrPostForAccount(accountNumber: string, legalForm: K2LegalForm): string | null {
  return k2BrMappingsFor(legalForm).find((m) => inRanges(accountNumber, m.ranges))?.concept ?? null
}

const RECLASSIFIED_ACCOUNTS_EKONOMISK_FORENING: Record<string, string> = {
  '2080': 'Aktiekapital (2080) finns inte i en ekonomisk förening (EFL 1 kap.): flytta saldot till 2083 Medlemsinsatser eller 2084 Förlagsinsatser innan årsredovisningen upprättas.',
  '2081': 'Aktiekapital (2081) finns inte i en ekonomisk förening (EFL 1 kap.): flytta saldot till 2083 Medlemsinsatser eller 2084 Förlagsinsatser innan årsredovisningen upprättas.',
  '2082': 'Ej registrerat aktiekapital (2082) finns inte i en ekonomisk förening: granska klassificeringen.',
  '2097': 'Överkursfond (2097) finns inte i en ekonomisk förening: granska klassificeringen (insatser hör till 2083/2087, förlagsinsatser till 2084).',
  '2088': RECLASSIFIED_ACCOUNTS['2088'],
  '2089': RECLASSIFIED_ACCOUNTS['2089'],
}

const RECLASSIFIED_ACCOUNTS_BY_TABLE: Readonly<Record<K2LegalForm, Record<string, string>>> = {
  aktiebolag: RECLASSIFIED_ACCOUNTS,
  ekonomisk_forening: RECLASSIFIED_ACCOUNTS_EKONOMISK_FORENING,
}

export interface K2MappingResult {
  /** The equity layout the mapping was built for (defaults to aktiebolag). */
  legalForm: K2LegalForm
  rr: ConceptAmounts
  br: ConceptAmounts
  /** Computed RR subtotals + BR totals, same orientation rules. */
  totals: {
    rorelseintakter: ConceptAmount
    rorelsekostnader: ConceptAmount
    rorelseresultat: ConceptAmount
    finansiellaPoster: ConceptAmount
    resultatEfterFinansiellaPoster: ConceptAmount
    bokslutsdispositioner: ConceptAmount
    resultatForeSkatt: ConceptAmount
    aretsResultat: ConceptAmount
    anlaggningstillgangar: ConceptAmount
    immateriellaAnlaggningstillgangar: ConceptAmount
    materiellaAnlaggningstillgangar: ConceptAmount
    finansiellaAnlaggningstillgangar: ConceptAmount
    varulager: ConceptAmount
    kortfristigaFordringar: ConceptAmount
    kortfristigaPlaceringar: ConceptAmount
    kassaBank: ConceptAmount
    omsattningstillgangar: ConceptAmount
    tillgangar: ConceptAmount
    bundetEgetKapital: ConceptAmount
    frittEgetKapital: ConceptAmount
    egetKapital: ConceptAmount
    obeskattadeReserver: ConceptAmount
    avsattningar: ConceptAmount
    langfristigaSkulder: ConceptAmount
    kortfristigaSkulder: ConceptAmount
    egetKapitalSkulder: ConceptAmount
  }
  warnings: string[]
  /** Accounts with balances that no mapping covered (should be none). */
  unmappedAccounts: Array<{ account: string; name: string; balance: number }>
  /**
   * With `currentYearOpen`: the current year's Årets resultat was derived
   * from the income statement (exact amounts), because its result is not
   * closed into equity yet. Absent otherwise.
   */
  currentYearDerived?: { result: number; carriedIn: number }
  /**
   * With `statedPrevious`: the posts whose comparison figure is the stated
   * one, not the books'. Absent when nothing is stated.
   */
  previousStated?: string[]
}

function netBalance(row: TrialBalanceRowLike, orientation: 'debit' | 'credit'): number {
  const net = roundOre(row.closing_debit - row.closing_credit)
  return orientation === 'debit' ? net : -net
}

function inRanges(account: string, ranges: Range[]): boolean {
  return ranges.some((range) => account >= range.start && account <= range.end)
}

/** BAS class 3-8: the result accounts, 8990-8999 included. */
function isResultAccount(account: string): boolean {
  return account >= '3' && account < '9'
}

const ARETS_RESULTAT_EGET_KAPITAL = 'AretsResultatEgetKapital'
const BALANSERAT_RESULTAT = 'BalanseratResultat'

interface UnclosedYearDerivation {
  /** The year's result according to its own income statement, exact. */
  result: number
  /** What the equity result account held before the year began, exact. */
  carriedIn: number
}

/**
 * The equity of a year that was never closed in these books.
 *
 * Closing a year moves its result off the result accounts (class 3-8) onto
 * the equity result account (2099); the mapper then reads Årets resultat
 * there. A year that was closed in another system and imported without that
 * entry has the result still on the result accounts: read as booked, Årets
 * resultat shows whatever happens to sit on 2099 and the year's balance sheet
 * is out by exactly the result. For the current year that is the user's to
 * fix (book the closing) and the mapper warns. A comparison year is behind
 * them, and its closing balance is what the next year has to open on
 * (balanskontinuitet, ÅRL 2 kap. 4 § p. 7), result included. So its equity is
 * derived here instead of demanded.
 *
 * Returns the derivation only when the books explain it to the öre:
 *   1. the result still on the result accounts of the full trial balance IS
 *      the income statement's result (nothing was closed, anywhere), and
 *   2. that amount is exactly what the balance sheet is out by, and
 *   3. the equity result account is empty, or holds a balance that was
 *      carried in and not touched during the year. Such a balance is an
 *      earlier year's result (2099 only ever holds the current year's result
 *      and moves to 2098 at year start: swedish-year-end-closing), so it is
 *      presented with 2098 under Balanserat resultat.
 * Anything else (a result closed against another account, a balance on 2099
 * that moved during the year, a difference that is not the result) returns
 * null: the figures stay as booked and the checks after smoothing warn.
 * Null too when the year is already consistent.
 */
function deriveUnclosedYearResult(
  fullRows: TrialBalanceRowLike[],
  rrExact: ConceptAmounts,
  brExact: ConceptAmounts,
  field: 'current' | 'previous',
  resultMapping: PostMapping,
): UnclosedYearDerivation | null {
  const exact = computeTotals(rrExact, brExact)
  const result = exact.aretsResultat[field]
  const assets = exact.tillgangar[field]
  const eqLiab = exact.egetKapitalSkulder[field]
  const booked = brExact[ARETS_RESULTAT_EGET_KAPITAL]?.[field]
  if (result === null || assets === null || eqLiab === null) return null
  if (booked === null || booked === undefined) return null

  const gap = roundOre(assets - eqLiab)
  if (isZeroOre(gap) && equalOre(result, booked)) return null

  const unclosed = sumOre(
    fullRows
      .filter((row) => isResultAccount(row.account_number))
      .map((row) => netBalance(row, 'credit')),
  )
  if (!equalOre(unclosed, result) || !equalOre(gap, unclosed)) return null
  if (isZeroOre(booked)) return { result, carriedIn: 0 }

  const untouched = fullRows
    .filter((row) => inRanges(row.account_number, resultMapping.ranges))
    .every(
      (row) =>
        row.period_debit !== undefined &&
        row.period_credit !== undefined &&
        isZeroOre(row.period_debit) &&
        isZeroOre(row.period_credit),
    )
  return untouched ? { result, carriedIn: booked } : null
}

/** Tells the reader which comparison figures were derived, and to check them. */
function unclosedYearNotice(derivation: UnclosedYearDerivation, account: string): string {
  const parts: string[] = []
  if (!isZeroOre(derivation.result)) {
    parts.push(
      `Jämförelseåret avslutades aldrig i bokföringen: årets resultat (${roundWhole(derivation.result)} kr) står kvar på resultatkontona. Årets resultat i jämförelseårets balansräkning är därför hämtat från resultaträkningen.`,
    )
  }
  if (!isZeroOre(derivation.carriedIn)) {
    parts.push(
      `Saldot på konto ${account} (${roundWhole(derivation.carriedIn)} kr) fanns redan vid jämförelseårets ingång och visas som Balanserat resultat.`,
    )
  }
  parts.push('Stäm av jämförelsetalen mot föregående års fastställda årsredovisning.')
  return parts.join(' ')
}

function exactSumForMapping(rows: TrialBalanceRowLike[], mapping: PostMapping): number {
  return sumOre(
    rows
      .filter((row) => inRanges(row.account_number, mapping.ranges))
      .map((row) => netBalance(row, mapping.balance)),
  )
}

function exactAmount(
  mapping: PostMapping,
  current: TrialBalanceRowLike[],
  previous: TrialBalanceRowLike[] | null,
): ConceptAmount {
  return {
    current: exactSumForMapping(current, mapping),
    previous: previous ? exactSumForMapping(previous, mapping) : null,
  }
}

function deviatingRowsTotal(
  rows: TrialBalanceRowLike[],
  rule: SignReclassificationRule,
): number {
  return sumOre(
    rows
      .filter((row) => inRanges(row.account_number, rule.ranges))
      .map((row) => netBalance(row, rule.balance))
      .filter((balance) => balance < 0),
  )
}

function applySignReclassifications(
  br: ConceptAmounts,
  current: TrialBalanceRowLike[],
  previous: TrialBalanceRowLike[] | null,
  warnings: string[],
): void {
  for (const rule of SIGN_RECLASSIFICATION_RULES) {
    const { sourceConcept, targetConcept } = SIGN_RECLASSIFICATION_POSTS[rule.id]
    let reclassified = false
    for (const field of ['current', 'previous'] as const) {
      const rows = field === 'current' ? current : previous
      if (!rows) continue
      const deviatingBalance =
        rule.mode === 'deviating_rows'
          ? deviatingRowsTotal(rows, rule)
          : exactSumForMapping(rows, {
              concept: sourceConcept,
              balance: rule.balance,
              ranges: rule.ranges,
            })
      if (deviatingBalance >= 0) continue

      const amountToMove = -deviatingBalance
      adjustConcept(br, sourceConcept, field, amountToMove)
      adjustConcept(br, targetConcept, field, amountToMove)
      reclassified = true
    }
    if (reclassified) warnings.push(rule.warning)
  }
}

function add(a: ConceptAmount, b: ConceptAmount, sign = 1): ConceptAmount {
  return {
    current: roundOre(a.current + sign * b.current),
    previous:
      a.previous === null && b.previous === null
        ? null
        : roundOre((a.previous ?? 0) + sign * (b.previous ?? 0)),
  }
}

const ZERO: ConceptAmount = { current: 0, previous: null }

function sumConcepts(
  amounts: ConceptAmounts,
  concepts: readonly string[],
  signs?: number[],
): ConceptAmount {
  let total: ConceptAmount = { current: 0, previous: null }
  concepts.forEach((concept, index) => {
    total = add(total, amounts[concept] ?? ZERO, signs?.[index] ?? 1)
  })
  return total
}

/**
 * Map current + previous trial balance pairs onto the K2 risbs posts.
 *
 * RR concepts come from the pre-closing TB (year-end closing excluded: the
 * closing entry books the result through 8999, or a closing from an earlier
 * version zeroed class 3-8); BR concepts come from the full TB (the closing
 * entry books 2099). See TrialBalancePair.
 *
 * The current year must be closed in the books: an unbooked result is
 * reported, never filled in. Only a year the caller marks as still open
 * (currentYearOpen: no closing entry yet) has it derived for a preview, and
 * the result names it (currentYearDerived). The comparison year is not the user's to close
 * now, so when it never was, its Årets resultat is derived from its own
 * income statement (deriveUnclosedYearResult) and a notice says so.
 *
 * `previous = null` → first fiscal year (jämförelsesiffror omitted,
 * which kontrollera 3006/3007 accepts only for year one).
 */
export function mapTrialBalancesToK2(
  current: TrialBalancePair,
  previous: TrialBalancePair | null,
  options: K2MappingOptions = {},
): K2MappingResult {
  const legalForm: K2LegalForm = options.legalForm ?? 'aktiebolag'
  const brMappings = k2BrMappingsFor(legalForm)
  const reclassifiedAccounts = RECLASSIFIED_ACCOUNTS_BY_TABLE[legalForm]
  const warnings: string[] = []
  const rr: ConceptAmounts = {}
  const rrExact: ConceptAmounts = {}
  const br: ConceptAmounts = {}
  const brExact: ConceptAmounts = {}

  for (const mapping of K2_RR_MAPPINGS) {
    rrExact[mapping.concept] = exactAmount(
      mapping,
      current.preClosing,
      previous?.preClosing ?? null,
    )
    const exact = rrExact[mapping.concept]
    rr[mapping.concept] = {
      current: roundWhole(exact.current),
      previous: exact.previous === null ? null : roundWhole(exact.previous),
    }
  }
  for (const mapping of brMappings) {
    brExact[mapping.concept] = exactAmount(mapping, current.full, previous?.full ?? null)
  }
  applySignReclassifications(brExact, current.full, previous?.full ?? null, warnings)

  // A finished year (the comparison year, or a prior year mapped on its own
  // for the flerårsöversikt) has its equity derived when it was never closed
  // in these books. Done on the exact amounts, before the posts are rounded,
  // so the rounding and residual smoothing below treat a derived Årets
  // resultat exactly like a booked one.
  const resultMapping = brMappings.find(
    (mapping) => mapping.concept === ARETS_RESULTAT_EGET_KAPITAL,
  )
  const resultAccount = resultMapping?.ranges[0]?.start ?? ''
  const unclosedYearNotices: string[] = []
  let currentYearDerived: UnclosedYearDerivation | null = null
  const finishedYears: Array<['current' | 'previous', TrialBalanceRowLike[]]> = []
  if (options.currentIsPriorYear || options.currentYearOpen) finishedYears.push(['current', current.full])
  if (previous) finishedYears.push(['previous', previous.full])
  for (const [field, fullRows] of finishedYears) {
    if (!resultMapping) continue
    const derivation = deriveUnclosedYearResult(fullRows, rrExact, brExact, field, resultMapping)
    if (!derivation) continue
    brExact[ARETS_RESULTAT_EGET_KAPITAL] = {
      ...brExact[ARETS_RESULTAT_EGET_KAPITAL],
      [field]: derivation.result,
    }
    adjustConcept(brExact, BALANSERAT_RESULTAT, field, derivation.carriedIn)
    if (field === 'current' && options.currentYearOpen && !options.currentIsPriorYear) {
      currentYearDerived = derivation
    } else {
      unclosedYearNotices.push(unclosedYearNotice(derivation, resultAccount))
    }
  }

  for (const mapping of brMappings) {
    const exact = brExact[mapping.concept]
    br[mapping.concept] = {
      current: roundWhole(exact.current),
      previous: exact.previous === null ? null : roundWhole(exact.previous),
    }
  }

  // Reclassification + unmapped sweep over balance-carrying accounts. Both TB
  // variants are swept: the full TB exposes unmapped BR accounts, the
  // pre-closing TB exposes unmapped RR accounts (zeroed in the full TB).
  const allMappings = [...K2_RR_MAPPINGS, ...brMappings]
  const unmappedAccounts: K2MappingResult['unmappedAccounts'] = []
  const seenReclass = new Set<string>()
  const seenAretsResultat = new Set<string>()
  for (const rows of [
    current.full,
    current.preClosing,
    previous?.full ?? [],
    previous?.preClosing ?? [],
  ]) {
    for (const row of rows) {
      const balance = Math.round(row.closing_debit - row.closing_credit)
      if (balance === 0) continue
      // A year imported already closed by another system carries the result
      // on 8999. The sweep used to report it as "beloppet saknas i
      // årsredovisningen" although the amount is exactly what the RR sum
      // derives (feedback seq 345150): say so, and ask for nothing. Årets
      // resultat (8990-8999) is deliberately mapped to no K2 concept: the RR
      // ranges stop at 8989 and computeTotals derives it from the RR sum.
      if (isAretsResultatAccount(row.account_number)) {
        if (!seenAretsResultat.has(row.account_number)) {
          seenAretsResultat.add(row.account_number)
          warnings.push(
            `Konto ${row.account_number} (${row.account_name}) ingår inte i K2-mappningen: årets resultat beräknas från resultaträkningens summa. Ingen åtgärd behövs.`,
          )
        }
        continue
      }
      const reclass = reclassifiedAccounts[row.account_number]
      if (reclass && !seenReclass.has(row.account_number)) {
        seenReclass.add(row.account_number)
        warnings.push(reclass)
      }
      const covered = allMappings.some((mapping) => inRanges(row.account_number, mapping.ranges))
      if (!covered && !unmappedAccounts.some((u) => u.account === row.account_number)) {
        unmappedAccounts.push({ account: row.account_number, name: row.account_name, balance })
      }
    }
  }
  for (const u of unmappedAccounts) {
    warnings.push(
      `Konto ${u.account} (${u.name}) med saldo ${u.balance} kr täcks inte av K2-mappningen: beloppet saknas i årsredovisningen.`,
    )
  }

  let totals = computeTotals(rr, br)

  // ---- öre-rounding residual smoothing ------------------------------------
  // Every tagged post is independently rounded to whole SEK, so the sum of
  // rounded posts can drift by ±1 kr from the rounded exact total even though
  // the underlying trial balance ties to the öre. Bolagsverket compares the
  // tagged totals exactly (kontrollera 3005), so a ±1 kr residual is
  // distributed back into a line item instead of tolerated. Deterministic
  // rule, per year:
  //   - BR: each side is reconciled to its rounded exact total. The residual
  //     is assigned only to a post with an exact öre amount on that side.
  //     Exact whole-krona posts, such as a booked reserve, are never changed.
  //   - RR: the residual (RR-resultat − konto 2099) is absorbed by the
  //     largest RR post: cost posts are increased by the residual, income
  //     posts decreased (ties broken toward the EARLIER post).
  // Multi-krona residuals are distributed over multiple fractional posts.
  // A residual without enough fractional posts is left for the exact balance
  // checks below instead of changing a booked whole-krona amount.
  let smoothedAny = false
  for (const field of ['current', 'previous'] as const) {
    if (field === 'previous' && previous === null) continue
    const rrSmoothed = smoothRrResidual(rr, rrExact, br, brExact, totals, field)
    const brSmoothed = smoothBrResidual(br, brExact, totals, field, brMappings)
    smoothedAny = smoothedAny || rrSmoothed || brSmoothed
  }
  if (smoothedAny) totals = computeTotals(rr, br)

  const statedPrevious = previous ? statedPreviousOf(options.statedPrevious, K2_RR_MAPPINGS, brMappings) : []
  // The comparison figures the user stated replace the books' for their
  // posts, after the books' rounding: they are whole kronor as printed in
  // last year's årsredovisning, and every sum is computed from them.
  if (statedPrevious.length > 0) {
    const stated = options.statedPrevious ?? {}
    for (const concept of statedPrevious) {
      const amounts = concept in rr ? rr : br
      amounts[concept] = { ...amounts[concept], previous: stated[concept] }
    }
    totals = computeTotals(rr, br)
  }

  // Internal consistency: the RR result must equal BR 2099 (årets resultat)
  // EXACTLY: if the year-end closing hasn't booked the result yet, warn
  // (the BR will not balance against RR otherwise). Rounding residuals were
  // smoothed above, so any remaining difference is a data problem.
  const brResult = br['AretsResultatEgetKapital'] ?? ZERO
  if (totals.aretsResultat.current !== brResult.current) {
    warnings.push(
      `Årets resultat enligt resultaträkningen (${totals.aretsResultat.current} kr) stämmer inte med konto 2099 (${brResult.current} kr). Kontrollera att bokslutet är genomfört (resultatdispositionen är bokförd).`,
    )
  }
  if (totals.tillgangar.current !== totals.egetKapitalSkulder.current) {
    warnings.push(
      `Balansräkningen balanserar inte: Summa tillgångar ${totals.tillgangar.current} kr ≠ Summa eget kapital och skulder ${totals.egetKapitalSkulder.current} kr (kontrollera-kod 3005).`,
    )
  }

  // The comparison year gets the same two checks. A year that was simply
  // never closed has been derived above and passes them; what is left is a
  // difference the books do not explain, and a comparison figure is never
  // adjusted on a guess: the figures stay as booked and the reader is told.
  // A stated column is checked by completeness on what it prints
  // (comparison-figures.ts), so these two checks of the books are not made on
  // it. The posts left unstated still print the books, so what is said about
  // the books stays, unless it is about the result and the result is stated.
  if (!statedPrevious.includes(ARETS_RESULTAT_EGET_KAPITAL)) warnings.push(...unclosedYearNotices)
  if (previous && statedPrevious.length === 0) {
    if (totals.aretsResultat.previous !== brResult.previous) {
      warnings.push(
        `Jämförelseårets resultat enligt resultaträkningen (${totals.aretsResultat.previous ?? 0} kr) stämmer inte med konto ${resultAccount} (${brResult.previous ?? 0} kr), och skillnaden kan inte förklaras av ett år som aldrig avslutades. Jämförelsetalen visas som de är bokförda: stäm av dem mot föregående års fastställda årsredovisning.`,
      )
    }
    if (totals.tillgangar.previous !== totals.egetKapitalSkulder.previous) {
      warnings.push(
        `Jämförelseårets balansräkning balanserar inte: Summa tillgångar ${totals.tillgangar.previous ?? 0} kr ≠ Summa eget kapital och skulder ${totals.egetKapitalSkulder.previous ?? 0} kr. Jämförelsetalen visas som de är bokförda: stäm av dem mot föregående års fastställda årsredovisning.`,
      )
    }
  }

  return {
    legalForm,
    rr,
    br,
    totals,
    warnings,
    unmappedAccounts,
    ...(currentYearDerived ? { currentYearDerived } : {}),
    ...(statedPrevious.length > 0 ? { previousStated: statedPrevious } : {}),
  }
}

/**
 * The concepts of `stated` that are posts of these tables, in table order:
 * a concept the tables do not have (another legal form's equity post) is
 * not a post of this report and is left out.
 */
function statedPreviousOf(
  stated: Readonly<Record<string, number>> | undefined,
  rrMappings: PostMapping[],
  brMappings: PostMapping[],
): string[] {
  if (!stated) return []
  return [...rrMappings, ...brMappings]
    .map((mapping) => mapping.concept)
    .filter((concept, index, all) => Number.isFinite(stated[concept]) && all.indexOf(concept) === index)
}

function adjustConcept(
  amounts: ConceptAmounts,
  concept: string,
  field: 'current' | 'previous',
  delta: number,
): void {
  const existing = amounts[concept] ?? { current: 0, previous: null }
  amounts[concept] = { ...existing, [field]: roundOre((existing[field] ?? 0) + delta) }
}

/** Absorb a ±1 kr rounding residual between the RR result and BR 2099. */
function smoothRrResidual(
  rr: ConceptAmounts,
  rrExact: ConceptAmounts,
  br: ConceptAmounts,
  brExact: ConceptAmounts,
  totals: K2MappingResult['totals'],
  field: 'current' | 'previous',
): boolean {
  const target = br['AretsResultatEgetKapital']?.[field]
  const result = totals.aretsResultat[field]
  if (target === null || target === undefined || result === null) return false
  const diff = result - target
  if (diff === 0) return false

  const exactResult = computeTotals(rrExact, brExact).aretsResultat[field]
  const exactTarget = brExact['AretsResultatEgetKapital']?.[field]
  if (exactResult === null || exactTarget === null || exactTarget === undefined) return false
  if (!equalOre(exactResult, exactTarget)) return false

  const direction = Math.sign(diff)
  const candidates = K2_RR_MAPPINGS.flatMap((mapping, index) => {
    const rounded = rr[mapping.concept]?.[field]
    const exact = rrExact[mapping.concept]?.[field]
    if (rounded === null || rounded === undefined || exact === null || exact === undefined) return []
    if (Math.abs(exact - rounded) < 0.000001) return []
    const delta = mapping.balance === 'debit' ? direction : -direction
    return [{ concept: mapping.concept, delta, error: Math.abs(rounded + delta - exact), index }]
  }).sort((left, right) => left.error - right.error || left.index - right.index)
  if (candidates.length < Math.abs(diff)) return false
  for (const candidate of candidates.slice(0, Math.abs(diff))) {
    adjustConcept(rr, candidate.concept, field, candidate.delta)
  }
  return true
}

/** Equity/liability-side posts (everything from Aktiekapital onwards). */
const FIRST_EQ_LIAB_MAPPING_INDEX = K2_BR_MAPPINGS.findIndex(
  (mapping) => mapping.concept === 'Aktiekapital',
)
const ASSET_MAPPINGS = K2_BR_MAPPINGS.slice(0, FIRST_EQ_LIAB_MAPPING_INDEX)

/**
 * Reconcile each BR side to its own rounded exact total without changing exact
 * posts. Residuals must not be netted across sides: doing so could make the
 * balance check pass while leaving one reported side different from its exact
 * accounting total.
 */
function smoothBrResidual(
  br: ConceptAmounts,
  brExact: ConceptAmounts,
  totals: K2MappingResult['totals'],
  field: 'current' | 'previous',
  brMappings: PostMapping[],
): boolean {
  // The equity candidates come from the table the mapping was built with:
  // an ekonomisk förening carries Medlemsinsatser and Forlagsinsatser instead
  // of the aktiebolag concepts, and a residual could otherwise find no
  // fractional post on that side. The asset mappings are shared by every
  // legal form, so everything else in the table is the equity/liability side.
  const eqLiabMappings = brMappings.filter((mapping) => !ASSET_MAPPINGS.includes(mapping))
  const assets = totals.tillgangar[field]
  const eqLiab = totals.egetKapitalSkulder[field]
  if (assets === null || eqLiab === null) return false
  const exactTotals = computeTotals({}, brExact)
  const exactAssets = exactTotals.tillgangar[field]
  const exactEqLiab = exactTotals.egetKapitalSkulder[field]
  if (exactAssets === null || exactEqLiab === null) return false
  if (!equalOre(exactAssets, exactEqLiab)) return false

  const sides = [
    { mappings: ASSET_MAPPINGS, rounded: assets, target: roundWhole(exactAssets) },
    { mappings: eqLiabMappings, rounded: eqLiab, target: roundWhole(exactEqLiab) },
  ]
  const residuals = sides.map((side) => side.target - side.rounded)
  if (residuals.every((residual) => residual === 0)) return false
  const plans = sides.map((side, index) => {
    const residual = residuals[index]
    if (residual === 0) return []
    const direction = Math.sign(residual)
    const candidates = side.mappings.flatMap((mapping, mappingIndex) => {
      if (mapping.concept === 'AretsResultatEgetKapital') return []
      const rounded = br[mapping.concept]?.[field]
      const exact = brExact[mapping.concept]?.[field]
      if (rounded === null || rounded === undefined || exact === null || exact === undefined) return []
      if (Math.abs(exact - rounded) < 0.000001) return []
      return [{
        concept: mapping.concept,
        error: Math.abs(rounded + direction - exact),
        index: mappingIndex,
      }]
    }).sort((left, right) => left.error - right.error || left.index - right.index)
    if (candidates.length < Math.abs(residual)) return null
    return candidates.slice(0, Math.abs(residual)).map((candidate) => ({
      concept: candidate.concept,
      delta: direction,
    }))
  })
  if (plans.some((plan) => plan === null)) return false
  for (const plan of plans) {
    for (const adjustment of plan ?? []) {
      adjustConcept(br, adjustment.concept, field, adjustment.delta)
    }
  }
  return plans.some((plan) => (plan?.length ?? 0) > 0)
}

function computeTotals(rr: ConceptAmounts, br: ConceptAmounts): K2MappingResult['totals'] {
  // ---- RR subtotals (credit-positive orientation) ----
  const rorelseintakter = sumConcepts(rr, [
    'Nettoomsattning',
    'ForandringLagerProdukterIArbeteFardigaVarorPagaendeArbetenAnnansRakning',
    'AktiveratArbeteEgenRakning',
    'OvrigaRorelseintakter',
  ])
  const rorelsekostnader = sumConcepts(rr, [
    'RavarorFornodenheterKostnader',
    'HandelsvarorKostnader',
    'OvrigaExternaKostnader',
    'Personalkostnader',
    'AvskrivningarNedskrivningarMateriellaImmateriellaAnlaggningstillgangar',
    'NedskrivningarOmsattningstillgangarUtoverNormalaNedskrivningar',
    'OvrigaRorelsekostnader',
  ])
  const rorelseresultat = add(rorelseintakter, rorelsekostnader, -1)
  const finansiellaPoster = sumConcepts(
    rr,
    [
      'ResultatAndelarKoncernforetag',
      'ResultatAndelarIntresseforetagGemensamtStyrda',
      'ResultatOvrigaforetagAgarintresse',
      'ResultatOvrigaFinansiellaAnlaggningstillgangar',
      'OvrigaRanteintakterLiknandeResultatposter',
      'NedskrivningarFinansiellaAnlaggningstillgangarKortfristigaPlaceringar',
      'RantekostnaderLiknandeResultatposter',
    ],
    [1, 1, 1, 1, 1, -1, -1],
  )
  const resultatEfterFinansiellaPoster = add(rorelseresultat, finansiellaPoster)
  const bokslutsdispositioner = sumConcepts(
    rr,
    [
      'ErhallnaKoncernbidrag',
      'LamnadeKoncernbidrag',
      'ForandringPeriodiseringsfond',
      'ForandringOveravskrivningar',
      'OvrigaBokslutsdispositioner',
    ],
    [1, -1, 1, 1, 1],
  )
  const resultatForeSkatt = add(resultatEfterFinansiellaPoster, bokslutsdispositioner)
  const skatter = sumConcepts(rr, ['SkattAretsResultat', 'OvrigaSkatter'])
  const aretsResultat = add(resultatForeSkatt, skatter, -1)

  // ---- BR totals ----
  // The post lists are BR_SECTION_CONCEPTS: the Balansrapport groups accounts
  // by the same lists, so a post moved between subtotals moves in both.
  const immateriella = sumConcepts(br, BR_SECTION_CONCEPTS.immateriellaAnlaggningstillgangar)
  const materiella = sumConcepts(br, BR_SECTION_CONCEPTS.materiellaAnlaggningstillgangar)
  const finansiella = sumConcepts(br, BR_SECTION_CONCEPTS.finansiellaAnlaggningstillgangar)
  const anlaggningstillgangar = add(add(immateriella, materiella), finansiella)
  const varulager = sumConcepts(br, BR_SECTION_CONCEPTS.varulager)
  const kortfristigaFordringar = sumConcepts(br, BR_SECTION_CONCEPTS.kortfristigaFordringar)
  const kortfristigaPlaceringar = sumConcepts(br, BR_SECTION_CONCEPTS.kortfristigaPlaceringar)
  const kassaBank = sumConcepts(br, BR_SECTION_CONCEPTS.kassaBank)
  const omsattningstillgangar = add(
    add(varulager, kortfristigaFordringar),
    add(kortfristigaPlaceringar, kassaBank),
  )
  const tillgangar = add(
    add(br['TecknatEjInbetaltKapital'] ?? ZERO, anlaggningstillgangar),
    omsattningstillgangar,
  )

  const bundetEgetKapital = sumConcepts(br, BR_SECTION_CONCEPTS.bundetEgetKapital)
  const frittEgetKapital = sumConcepts(br, BR_SECTION_CONCEPTS.frittEgetKapital)
  const egetKapital = add(bundetEgetKapital, frittEgetKapital)
  const obeskattadeReserver = sumConcepts(br, BR_SECTION_CONCEPTS.obeskattadeReserver)
  const avsattningar = sumConcepts(br, BR_SECTION_CONCEPTS.avsattningar)
  const langfristigaSkulder = sumConcepts(br, BR_SECTION_CONCEPTS.langfristigaSkulder)
  const kortfristigaSkulder = sumConcepts(br, BR_SECTION_CONCEPTS.kortfristigaSkulder)
  const egetKapitalSkulder = add(
    add(add(egetKapital, obeskattadeReserver), add(avsattningar, langfristigaSkulder)),
    kortfristigaSkulder,
  )

  return {
    rorelseintakter,
    rorelsekostnader,
    rorelseresultat,
    finansiellaPoster,
    resultatEfterFinansiellaPoster,
    bokslutsdispositioner,
    resultatForeSkatt,
    aretsResultat,
    anlaggningstillgangar,
    immateriellaAnlaggningstillgangar: immateriella,
    materiellaAnlaggningstillgangar: materiella,
    finansiellaAnlaggningstillgangar: finansiella,
    varulager,
    kortfristigaFordringar,
    kortfristigaPlaceringar,
    kassaBank,
    omsattningstillgangar,
    tillgangar,
    bundetEgetKapital,
    frittEgetKapital,
    egetKapital,
    obeskattadeReserver,
    avsattningar,
    langfristigaSkulder,
    kortfristigaSkulder,
    egetKapitalSkulder,
  }
}
