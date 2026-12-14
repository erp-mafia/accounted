import { roundOre, wholeKronaPercentage } from '@/lib/money'
import { avgiftAgeTier } from '@/lib/salary/avgift-tier'
import type { EfDeclarationItem } from './types'

/** Full egenavgifter rate (active business, 7 karensdagar, below the age limit of EGENAVGIFTER_PENSIONER). */
export const EGENAVGIFTER_FULL = 0.2897
/**
 * Reduced rate, ålderspensionsavgift only (socialavgiftslagen 3 kap. 15 och
 * 16 §§): for someone who has turned 67 at the start of the beskattningsår
 * (66 for inkomstår 2025), and for someone younger who had hel sjuk- eller
 * aktivitetsersättning some part of the year or hel ålderspension the whole
 * year. Someone born 1937 or earlier pays none (category 'none').
 */
export const EGENAVGIFTER_PENSIONER = 0.1021
/** Passive business uses SLP rate instead. */
export const SLP_FOR_PASSIVE = 0.2426

/** Schablonavdrag percentages (R43 in NE-bilaga). */
export const SCHABLONAVDRAG_FULL = 0.25
export const SCHABLONAVDRAG_PENSIONER = 0.10
export const SCHABLONAVDRAG_PASSIVE = 0.20

/**
 * The rows of Skatteverket's table "Avgift och schablonavdrag för inkomstår
 * 2025" (and 2026), as categories:
 *
 *   full       "Född 1959 eller senare": 28,97 %, schablonavdrag 25 %
 *   pensioner  "Född 1938-1958", and born later with hel sjuk- eller
 *              aktivitetsersättning or a whole year's hel ålderspension:
 *              10,21 %, schablonavdrag 10 %
 *   none       "Född 1937 eller tidigare": 0 %, schablonavdrag 0 %
 *   passive    "Passiv näringsverksamhet": särskild löneskatt 24,26 %,
 *              schablonavdrag 20 %
 */
export const EGENAVGIFT_CATEGORIES = ['full', 'pensioner', 'none', 'passive'] as const
export type EgenavgiftCategory = (typeof EGENAVGIFT_CATEGORIES)[number]

const RATES: Record<EgenavgiftCategory, { schablon: number; avgifter: number }> = {
  full: { schablon: SCHABLONAVDRAG_FULL, avgifter: EGENAVGIFTER_FULL },
  pensioner: { schablon: SCHABLONAVDRAG_PENSIONER, avgifter: EGENAVGIFTER_PENSIONER },
  none: { schablon: 0, avgifter: 0 },
  passive: { schablon: SCHABLONAVDRAG_PASSIVE, avgifter: SLP_FOR_PASSIVE },
}

/**
 * The age at the start of the income year from which only the
 * ålderspensionsavgift is paid: "Den som vid ingången av beskattningsåret har
 * fyllt 67 år ska bara betala ålderspensionsavgiften" (socialavgiftslagen
 * 3 kap. 15 §, SFS 2022:889, from inkomstår 2026), 66 for inkomstår 2025.
 * Null before 2025: no year earlier than Skatteverket's 2025 table is read here.
 */
function reducedRateAge(incomeYear: number): number | null {
  if (incomeYear < 2025) return null
  return incomeYear >= 2026 ? 67 : 66
}

/**
 * The last birth year that pays only the ålderspensionsavgift in an income
 * year, read by birth year as Skatteverket's tables read 15 § (inkomstår 2025
 * and 2026 both "Född 1938-1958"). Null when no table is read for the year.
 */
export function egenavgiftReducedBornUpTo(incomeYear: number): number | null {
  const age = reducedRateAge(incomeYear)
  return age === null ? null : incomeYear - 1 - age
}

/** What the owner's personnummer gives for aktiv näringsverksamhet in one income year. */
export interface EgenavgiftBirthYearRow {
  birthYear: number
  incomeYear: number
  category: Exclude<EgenavgiftCategory, 'passive'>
}

const CATEGORY_OF_AGE_TIER = { exempt: 'none', reduced: 'pensioner', standard: 'full' } as const

/**
 * Skatteverket's birth-year row for aktiv näringsverksamhet, from the owner's
 * 12-digit personnummer (the firm's NE identity): born 1937 or earlier 0 %,
 * turned the reduced-rate age by the year's start 10,21 %, everyone else
 * full. The same age tiers as the arbetsgivaravgifter (lib/salary/avgift-tier).
 * Null without a personnummer or a table for the year. Passiv näringsverksamhet
 * and the sjuk-, aktivitetsersättning and ålderspension rows are the owner's
 * answers: a birth year never gives them.
 */
export function egenavgiftBirthYearRow(personnummer12: string | null, incomeYear: number): EgenavgiftBirthYearRow | null {
  const age = reducedRateAge(incomeYear)
  if (age === null || !personnummer12 || !/^(18|19|20)\d{10}$/.test(personnummer12)) return null
  return {
    birthYear: Number(personnummer12.slice(0, 4)),
    incomeYear,
    category: CATEGORY_OF_AGE_TIER[avgiftAgeTier(personnummer12, incomeYear, age)],
  }
}

/** Where the category the figures use comes from. */
export type EgenavgiftCategorySource = 'chosen' | 'birth_year' | 'default'

/**
 * The category the figures use: the owner's choice, else the birth year's
 * row, else full (no personnummer, or an income year without a table).
 */
export function effectiveEgenavgiftCategory(
  chosen: EgenavgiftCategory | undefined,
  birthYearRow: EgenavgiftBirthYearRow | null | undefined,
): { category: EgenavgiftCategory; source: EgenavgiftCategorySource } {
  if (chosen) return { category: chosen, source: 'chosen' }
  if (birthYearRow) return { category: birthYearRow.category, source: 'birth_year' }
  return { category: 'full', source: 'default' }
}

/** Skatteverket's figures for a birth-year row, in its own words. */
const ROW_TEXT: Record<EgenavgiftBirthYearRow['category'], string> = {
  full: 'full avgift, 28,97 procent, och schablonavdrag 25 procent',
  pensioner: 'bara ålderspensionsavgiften, 10,21 procent, och schablonavdrag 10 procent',
  none: 'inga egenavgifter och inget schablonavdrag (0 procent)',
}

/**
 * What the owner is told about the category against the birth year: why a
 * proposed row is not full, a chosen category the table contradicts, and the
 * condition a younger owner needs for the reduced rate. Passive has no
 * birth-year row in the table, so it is never compared.
 */
function categoryNotes(
  category: EgenavgiftCategory,
  source: EgenavgiftCategorySource,
  row: EgenavgiftBirthYearRow | null | undefined,
): string[] {
  if (!row || category === 'passive') return []
  const born = `Personnumret ger födelseår ${row.birthYear}.`
  if (source === 'birth_year') {
    return row.category === 'full'
      ? []
      : [`${born} För inkomstår ${row.incomeYear} ger Skatteverkets tabell då ${ROW_TEXT[row.category]} vid aktiv näringsverksamhet. Kategorin följer födelseåret tills du väljer en annan.`]
  }
  if (category === row.category) return []
  if (category === 'pensioner' && row.category === 'full') {
    return [
      `${born} Den sänkta avgiften gäller dig då bara om du under ${row.incomeYear} har fått hel sjuk- eller aktivitetsersättning, eller under hela året hel ålderspension (Skatteverket).`,
    ]
  }
  return [
    `${born} För inkomstår ${row.incomeYear} ger Skatteverkets tabell då ${ROW_TEXT[row.category]} vid aktiv näringsverksamhet. Kontrollera vald kategori.`,
  ]
}

/**
 * R42 under 1 000 kr gives R43 0. No egenavgifter or särskild löneskatt are
 * taken then (socialavgiftslagen 3 kap. 14 §: "Inga egenavgifter skall betalas
 * om avgiftsunderlaget understiger 1 000 kronor"; lag 1990:659 2 §: "Skatt
 * betalas inte då skatteunderlaget understiger 1 000 kronor"), and R43 only
 * covers the year's avgifter (inkomstskattelagen 16 kap. 29 §: "ett belopp som
 * sätts av för att täcka egenavgifterna för beskattningsåret"; Skatteverket's
 * NE guide: "I ruta R43 gör du avdrag för de avgifter som du ska betala för
 * beskattningsåret"). Skatteverket's NE instruction for R42, on its page
 * "NE-bilaga vid avslutad näringsverksamhet" (the NE that reconciles
 * egenavgifter after a closure), says it outright: "Om summan är mindre än
 * 1 000 kronor: ... Du behöver inte göra något schablonavdrag i ruta 43. Om
 * summan är 1 000 kronor eller mera: gör ett schablonavdrag i ruta 43."
 */
export const AVGIFT_FLOOR_KR = 1_000

/** Why R43 is 0 under AVGIFT_FLOOR_KR, in Skatteverket's words. */
export const EGENAVGIFTER_UNDER_1000 =
  'R42 är under 1 000 kr, så R43 är 0. Skatteverket: "Du betalar inte egenavgifter om avgiftsunderlaget understiger 1 000 kronor", och särskild löneskatt tas inte heller ut då (lag 1990:659 2 §). Skatteverkets anvisning till ruta 42: "Om summan är mindre än 1 000 kronor: ... Du behöver inte göra något schablonavdrag i ruta 43."'

export interface EgenavgifterInput {
  /**
   * NE R42, överskott före årets avdrag för egenavgifter: R35 - R36 + R37
   * - R38 - R39 + R40 - R41. The schablonavdrag in R43 is at most 25 % of
   * "det resultat som näringsverksamheten visar före ruta R43"
   * (Skatteverket, NE hjälptext R43). The preview computes it.
   */
  surplusBeforeEgenavgifter: number
  /** The category the owner chose. Absent: the birth year's row, else 'full'. */
  category?: EgenavgiftCategory
  /** The owner's birth-year row (egenavgiftBirthYearRow), when the personnummer gives one. */
  birthYearRow?: EgenavgiftBirthYearRow | null
}

export interface EgenavgifterComputation {
  category: EgenavgiftCategory
  /** Where the category comes from: the owner, the birth year, or the default. */
  categorySource: EgenavgiftCategorySource
  /** The owner's birth year from the personnummer, when it gives one. */
  birthYear: number | null
  /** NE R42, signed. */
  surplusBeforeEgenavgifter: number
  /** R42 when positive, else 0: what the schablon applies to. */
  netSurplusForSchablon: number
  schablonavdragRate: number
  /** R43: schablonavdrag applied to net surplus. */
  schablonavdrag: number
  egenavgifterRate: number
  /** Estimated egenavgifter for the year: for planning only; the exact
   *  amount is set by Skatteverket. */
  estimatedEgenavgifter: number
}

/**
 * NE R43, the year's schablonavdrag for egenavgifter, from R42.
 *
 * NEVER produces a journal entry: egenavgifter for enskild firma are paid
 * personally by the owner via Inkomstdeklaration 1, not by the business.
 */
export function calculateEgenavgifter(input: EgenavgifterInput): EfDeclarationItem {
  const { category, source } = effectiveEgenavgiftCategory(input.category, input.birthYearRow)
  const rates = RATES[category]

  // roundOre before either use below: a caller's sum of doubles can drift
  // just under a whole krona and take the schablonavdrag a krona low (#2597).
  const r42 = roundOre(input.surplusBeforeEgenavgifter)
  const netSurplus = Math.max(0, r42)
  // Under 1 000 kr nothing is taken, so nothing is deducted (EGENAVGIFTER_UNDER_1000).
  const belowAvgiftFloor = netSurplus > 0 && netSurplus < AVGIFT_FLOOR_KR
  // Öre dropped (the NE-bilaga takes hela kronor), computed in integer öre so float noise
  // cannot lose a krona.
  const schablonavdrag = belowAvgiftFloor ? 0 : wholeKronaPercentage(netSurplus, Math.round(rates.schablon * 100))
  const estimatedEgenavgifter = belowAvgiftFloor ? 0 : Math.round(netSurplus * rates.avgifter)

  const warnings: string[] = categoryNotes(category, source, input.birthYearRow)
  if (category === 'full' && netSurplus > 40_000) {
    warnings.push(
      'För aktiv näringsverksamhet med överskott > 40 000 kr ges en automatisk nedsättning av egenavgifterna (7,5 %, max 15 000 kr/år) av Skatteverket.',
    )
  }
  if (r42 <= 0) {
    warnings.push('Inget överskott att beräkna egenavgifter på.')
  } else if (belowAvgiftFloor && rates.avgifter > 0) {
    warnings.push(EGENAVGIFTER_UNDER_1000)
  }

  const computation: EgenavgifterComputation = {
    category,
    categorySource: source,
    birthYear: input.birthYearRow?.birthYear ?? null,
    surplusBeforeEgenavgifter: r42,
    netSurplusForSchablon: netSurplus,
    schablonavdragRate: rates.schablon,
    schablonavdrag,
    egenavgifterRate: rates.avgifter,
    estimatedEgenavgifter,
  }

  return {
    kind: 'egenavgifter',
    label: 'Egenavgifter: schablonavdrag',
    description: belowAvgiftFloor
      ? 'Överskottet före avdrag för egenavgifter (NE R42) är under 1 000 kr: inga egenavgifter eller särskild löneskatt tas ut, så R43 är 0.'
      : `Schablonavdrag ${Math.round(rates.schablon * 100)} % av överskottet före avdrag för egenavgifter (NE R42). Fylls i i R43. Faktiska avgifter beräknas av Skatteverket.`,
    amount: schablonavdrag,
    ne_ruta: 'R43',
    computation: computation as unknown as Record<string, unknown>,
    warnings,
  }
}
