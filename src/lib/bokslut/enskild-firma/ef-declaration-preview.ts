import type { SupabaseClient } from '@supabase/supabase-js'
import type { EntityType } from '@/types'
import { filesIncomeReturn, resolveCompanyEntityType } from '@/lib/company/entity-type'
import { generateNEDeclaration } from '@/lib/reports/ne-bilaga/ne-engine'
import type { NEDeclaration } from '@/lib/reports/ne-bilaga/types'
import { swedishNumberKind, toRedovisare12 } from '@/lib/invariants/org-number'
import {
  calculateEgenavgifter,
  effectiveEgenavgiftCategory,
  egenavgiftBirthYearRow,
  type EgenavgiftCategory,
  type EgenavgiftCategorySource,
} from './egenavgifter-calculator'
import { calculateRantefordelning } from './rantefordelning-calculator'
import { truncateToWholeKronor } from '@/lib/money'
import {
  classifyEfPfonder,
  proposeEfPfondAteforing,
  proposeEfPfondAvsattning,
  type EfExistingFond,
  type EfFondState,
} from './periodiseringsfond-ef'
import { calculateExpansionsfondChange } from './expansionsfond-calculator'
import { calculatePensionssparande } from './pensionssparande-calculator'
import { ink1Transfers, neResult, R44_R46_NOT_COMPUTED, R48_TO_R24_NEXT_YEAR, type EfInk1Transfer } from './ink1-transfers'
import type { EfDeclarationItem, EfNeRutor, EfOvrigUppgift } from './types'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'
import type { RegisteredFormNotice } from '@/lib/company/registered-form'
import { getErrorEntry } from '@/lib/errors/structured-errors'

export interface EfDeclarationPreviewInput {
  /** The egenavgift category the owner chose. Absent: the owner's birth year gives it, else full. */
  category?: EgenavgiftCategory
  /** Kapitalunderlag för räntefördelning: the previous year's closing
   *  balance (IL 33 kap), as on hjälpblankett SKV 2196, the addition of
   *  sparat fördelningsbelopp included. */
  kapitalunderlag?: number
  /** Sparat fördelningsbelopp from earlier years (last year's NE, Övriga
   *  uppgifter). Used directly in R30 on top of this year's
   *  fördelningsbelopp; it is already part of the kapitalunderlag. */
  sparatFordelningsbelopp?: number
  /** Kapitalunderlag för expansionsfond: this year's closing balance
   *  (IL 34 kap). A different date from the räntefördelning one, so it
   *  is never derived from it. */
  expansionsfondKapitalunderlag?: number
  priorYearSchablonavdrag?: number
  priorYearActualCharged?: number
  pfondDesiredAmount?: number
  /**
   * Periodiseringsfonder from earlier years (NE R34 of each year), one per
   * avsättningsår. An enskild firma never books them (K1), so the books
   * cannot give them: the owner enters them, like the expansionsfond
   * balance. The fund in its sixth year after the avsättning is återförd.
   */
  pfondExistingFonder?: EfExistingFond[]
  expansionsfondExistingBalance?: number
  expansionsfondDesiredChange?: number
  /**
   * NE R38: egna pensionspremier eller inbetalning på pensionssparkonto, as
   * the owner paid them. Booked as an eget uttag, so the books cannot give
   * it. R39 is 24,26 % of it; neither is allowed for passive verksamhet.
   */
  pensionPremiums?: number
  /**
   * The company's legal form when the caller already resolved it (the
   * readiness aggregator); saves the companies read. Never a guess: an
   * invalid hint falls back to companies.entity_type.
   */
  entityType?: EntityType
}

/**
 * Egenavgifter, räntefördelning and the EF periodiseringsfond exist only for
 * a form that files NE-bilagan. Same shape as the NE engine's refusal
 * (lib/reports/ne-bilaga/ne-engine.ts), with a stable code so an MCP client
 * can dispatch on it instead of parsing prose.
 */
export class EfDeclarationNotApplicableError extends Error {
  readonly code = 'EF_DECLARATION_WRONG_LEGAL_FORM'
  constructor(readonly entityType: EntityType) {
    super(
      `EF declaration preview is only for a form that files NE-bilagan (enskild firma); this company is ${entityType}`,
    )
    this.name = 'EfDeclarationNotApplicableError'
  }
}

export interface EfDeclarationFigures {
  /** The cards, in the order of the form: R30/R31, R32, R34, R36/R37, R38, R43. */
  items: EfDeclarationItem[]
  /**
   * Every earlier fund the caller entered, oldest first, with its last year
   * and whether it returns now. Only `mandatory` and `overdue` funds are in
   * `items`; an `optional` one stays unless the owner chooses otherwise.
   */
  pfondFonder: EfFondState[]
  /** NE-bilaga sida 2 from R12 to R43, and the result in R47 or R48, whole kronor. */
  rutor: EfNeRutor
  /** The Övriga uppgifter the form asks for in this case (its footnotes 4 and 5). */
  ovrigaUppgifter: EfOvrigUppgift[]
  /** What the figures leave out, for the owner to check. */
  warnings: string[]
  /**
   * The egenavgift category the figures use: the owner's choice, else the
   * row Skatteverket's table gives the birth year in the firm's personnummer,
   * else full. birthYear is null when the personnummer gives none.
   */
  egenavgiftCategory: { category: EgenavgiftCategory; source: EgenavgiftCategorySource; birthYear: number | null }
  /** What the owner carries to Inkomstdeklaration 1, with the punkt, in the declaration's order (ink1-transfers.ts). */
  ink1: EfInk1Transfer[]
}

export interface EfDeclarationPreview extends EfDeclarationFigures {
  fiscalPeriod: {
    id: string
    name: string
    period_start: string
    period_end: string
  }
  /** NE R11 (bokfört resultat), whole kronor. */
  bookedSurplus: number
  /**
   * The register naming another form than the enskild firma
   * (lib/company/registered-form.ts): the figures follow the enskild firma's
   * rules. Its text is also first in warnings.
   */
  registeredForm: RegisteredFormNotice | null
  /**
   * Why the NE-bilaga's SRU download is refused, for the download to wait on:
   * the NE's sruBlockers, then the firm's number when it is no personnummer
   * (sru-generator.ts refuses that file with FILING_IDENTITY_REFUSED).
   */
  sruBlockers: string[]
}

/**
 * R29 is the booked result with R13 and R14 from the BAS accounts; R15-R28
 * are not computed. Said on every preview: the owner is the one who knows
 * whether they have such adjustments, and every figure after R29 moves with
 * them.
 */
export const R29_FROM_BOOKED_RESULT =
  'R29 utgår från bokfört resultat (R12) med ej avdragsgilla kostnader (R13) och ej skattepliktiga intäkter (R14) från de BAS-konton kontoplanen anger. Övriga justeringar i R15-R28, till exempel underskott från förra året (R24), är inte med: har du sådana ändras R29 och alla belopp efter den.'

function listYears(years: number[]): string {
  if (years.length <= 1) return years.join('')
  return `${years.slice(0, -1).join(', ')} och ${years[years.length - 1]}`
}

/**
 * The återföring that cannot wait, as the one NE R32 figure it is on the
 * form, naming every fund year in it.
 */
function mandatoryAteforing(fonder: EfExistingFond[], fiscalYear: number): EfDeclarationItem | null {
  const perFund = proposeEfPfondAteforing({ existingFonder: fonder, closingYear: fiscalYear })
  if (perFund.length === 0) return null
  const years = perFund.map((item) => item.computation.cohort_year as number)
  const amount = truncateToWholeKronor(perFund.reduce((sum, item) => sum + item.amount, 0))
  return {
    kind: 'periodiseringsfond_ateforing',
    label: `${years.length === 1 ? 'Periodiseringsfond' : 'Periodiseringsfonder'} ${listYears(years)}: återföring`,
    description:
      'Måste återföras i år, senast det sjätte året efter avsättningen. Fylls i i NE-bilaga R32 och ökar överskottet före årets avsättning (R33). Bokförs inte.',
    amount,
    ne_ruta: 'R32',
    computation: { cohorts: perFund.map((item) => item.computation), total: amount },
    warnings: perFund.flatMap((item) => item.warnings),
  }
}

/**
 * NE-bilaga sida 2 from the booked result, in the form's order: each sum is
 * defined once here and each deduction by its calculator, from the sum the
 * form caps it at.
 *
 *   R29 = R12 (= R11) + R13 - R14 (R15-R28 not computed)
 *   R30/R31 räntefördelning, R30 at most R29
 *   R32 återföring of earlier periodiseringsfonder
 *   R33 = R29 - R30 + R31 + R32; R34 at most 30 % of R33
 *   R35 = R33 - R34; R36 at most R35 and the 125,94 % room, R37 minskning
 *   R38 the owner's pension savings, R39 24,26 % of R38
 *   R42 = R35 - R36 + R37 - R38 - R39 + R40 - R41; R43 a schablon of R42
 *   R47 or R48 = R42 - R43 (R44-R46 not computed)
 */
export function buildEfDeclarationFigures(
  bookedSurplus: number,
  period: { period_start: string; period_end: string },
  input: EfDeclarationPreviewInput = {},
  /**
   * R13 and R14: the year's non-deductible costs and non-taxable income, as
   * the NE-bilaga's sida 2 gives them (lib/reports/tax-adjustments.ts, the
   * detection the aktiebolag's INK2S reads too). 0 when not given.
   */
  adjustments: { nonDeductibleExpenses: number; nonTaxableIncome: number } = {
    nonDeductibleExpenses: 0,
    nonTaxableIncome: 0,
  },
  /**
   * The owner's 12-digit personnummer, the NE file's identity: its birth year
   * gives the egenavgift category when the owner has chosen none. Null when
   * the firm's number is no personnummer.
   */
  ownerPersonnummer: string | null = null,
): EfDeclarationFigures {
  const fiscalYear = parseInt(period.period_end.slice(0, 4), 10)
  const warnings = [R29_FROM_BOOKED_RESULT]
  const items: EfDeclarationItem[] = []
  const birthYearRow = egenavgiftBirthYearRow(ownerPersonnummer, fiscalYear)
  const egenavgiftCategory = effectiveEgenavgiftCategory(input.category, birthYearRow)

  const r12 = truncateToWholeKronor(bookedSurplus)
  const r13 = Math.max(0, truncateToWholeKronor(adjustments.nonDeductibleExpenses))
  const r14 = Math.max(0, truncateToWholeKronor(adjustments.nonTaxableIncome))
  const r29 = r12 + r13 - r14

  const rantefordelning = calculateRantefordelning({
    kapitalunderlag: input.kapitalunderlag ?? 0,
    sparatFordelningsbelopp: input.sparatFordelningsbelopp,
    resultBeforeRantefordelning: r29,
    periodStart: period.period_start,
    periodEnd: period.period_end,
  })
  items.push(...rantefordelning.items)
  warnings.push(...rantefordelning.warnings)
  const { r30, r31 } = rantefordelning

  // Funds in or past their sixth year return now, oldest first.
  const fonder = input.pfondExistingFonder ?? []
  const ateforing = mandatoryAteforing(fonder, fiscalYear)
  if (ateforing) items.push(ateforing)
  const r32 = ateforing?.amount ?? 0

  // R33, the för periodiseringsfond justerade resultatet (IL 30 kap 6 §):
  // before any avdrag för egenavgifter, which comes later on the form
  // (R40-R43) and which 6 § adds back.
  const r33 = r29 - r30 + r31 + r32
  const pfond = proposeEfPfondAvsattning({
    surplus: r33,
    fiscalYear,
    desiredAmount: input.pfondDesiredAmount,
  })
  if (pfond) items.push(pfond)
  const r34 = pfond?.amount ?? 0

  const r35 = r33 - r34
  const expansionsfond = calculateExpansionsfondChange({
    kapitalunderlag: input.expansionsfondKapitalunderlag,
    existingBalance: input.expansionsfondExistingBalance,
    desiredChange: input.expansionsfondDesiredChange,
    resultBeforeExpansionsfond: r35,
  })
  if (expansionsfond.item) items.push(expansionsfond.item)
  const { r36, r37 } = expansionsfond

  const pension = calculatePensionssparande({ amount: input.pensionPremiums, category: egenavgiftCategory.category })
  if (pension.item) items.push(pension.item)
  const { r38, r39 } = pension

  const r40 = Math.max(0, truncateToWholeKronor(input.priorYearSchablonavdrag ?? 0))
  const r41 = truncateToWholeKronor(input.priorYearActualCharged ?? 0)
  const r42 = r35 - r36 + r37 - r38 - r39 + r40 - r41
  const egenavgifter = calculateEgenavgifter({ surplusBeforeEgenavgifter: r42, category: input.category, birthYearRow })
  items.push(egenavgifter)
  const r43 = egenavgifter.amount

  const { R47: r47, R48: r48 } = neResult(r42, r43)
  warnings.push(R44_R46_NOT_COMPUTED)
  if (r48 > 0) warnings.push(R48_TO_R24_NEXT_YEAR)

  const ovrigaUppgifter: EfOvrigUppgift[] = []
  const kapitalunderlag = truncateToWholeKronor(input.kapitalunderlag ?? 0)
  if (rantefordelning.kapitalunderlagRequired && kapitalunderlag > 0) {
    ovrigaUppgifter.push({ faltkod: '8009', label: 'Kapitalunderlag för räntefördelning (positivt)', amount: kapitalunderlag })
  }
  if (rantefordelning.kapitalunderlagRequired && kapitalunderlag < 0) {
    ovrigaUppgifter.push({ faltkod: '8010', label: 'Kapitalunderlag för räntefördelning (negativt)', amount: -kapitalunderlag })
  }
  if (rantefordelning.sparatTillNastaAr > 0) {
    ovrigaUppgifter.push({
      faltkod: '8011',
      label: 'Positivt fördelningsbelopp som sparas till nästa beskattningsår',
      amount: rantefordelning.sparatTillNastaAr,
    })
  }
  // Footnote 5: given by one who has an expansionsfond left at year-end.
  if (expansionsfond.newBalance > 0 && input.expansionsfondKapitalunderlag !== undefined) {
    ovrigaUppgifter.push({
      faltkod: '8012',
      label: 'Kapitalunderlag expansionsfond (positivt)',
      amount: Math.max(0, truncateToWholeKronor(input.expansionsfondKapitalunderlag)),
    })
  }

  return {
    items,
    pfondFonder: classifyEfPfonder(fonder, fiscalYear),
    rutor: { R12: r12, R13: r13, R14: r14, R29: r29, R30: r30, R31: r31, R32: r32, R33: r33, R34: r34, R35: r35, R36: r36, R37: r37, R38: r38, R39: r39, R40: r40, R41: r41, R42: r42, R43: r43, R47: r47, R48: r48 },
    ovrigaUppgifter,
    warnings,
    egenavgiftCategory: { ...egenavgiftCategory, birthYear: birthYearRow?.birthYear ?? null },
    ink1: ink1Transfers({ R30: r30, R31: r31, R36: r36, R37: r37, R38: r38, R47: r47, R48: r48 }, egenavgiftCategory.category === 'passive'),
  }
}

/**
 * Server-side mirror of the EfDeclarationSection client logic. The MCP tool
 * (Phase 7) calls this so agents can preview the same numbers without
 * round-tripping through the browser. Inputs default to "no adjustment"
 * which produces just the egenavgifter line.
 *
 * `neDeclaration` is the period's NE declaration when the caller has built it
 * already: a door that files that declaration passes it, so the sida 2 figures
 * are checked against the very R11, R13 and R14 the file carries, not against
 * a second build that a booking or a changed momskod in between could move.
 */
export async function computeEfDeclarationPreview(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  input: EfDeclarationPreviewInput = {},
  neDeclaration?: NEDeclaration,
): Promise<EfDeclarationPreview> {
  // Resolved before any other read, never defaulted: an aktiebolag or an
  // ideell förening has no egenavgifter and no NE-bilaga, so computing the
  // figures at all would hand an agent numbers that mean nothing for it.
  const form = await resolveCompanyEntityType(supabase, companyId, input.entityType)
  if (filesIncomeReturn(form) !== 'NE') throw new EfDeclarationNotApplicableError(form)

  const periodRead = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = requireFiscalPeriod(periodRead)

  // The base is NE R11 (bokfört resultat), the figure the declaration starts
  // from. The operating income statement leaves out every year-end entry, so
  // booked avskrivningar and the kontantmetod cut-off would be missing from
  // the surplus.
  const ne = neDeclaration ?? (await generateNEDeclaration(supabase, companyId, fiscalPeriodId))
  const bookedSurplus = ne.rutor.R11
  // The owner's personnummer as the NE file states it (sru-generator.ts): a
  // legal person's number on the firm has no birth year.
  const { orgNumber, entityType } = ne.companyInfo
  const ownerPersonnummer =
    orgNumber && swedishNumberKind(orgNumber) === 'person' ? toRedovisare12(orgNumber, entityType) : null

  // R13 and R14 as the NE-bilaga files them (the declaration's sida 2), so
  // the preview and the SRU file cannot disagree.
  const figures = buildEfDeclarationFigures(
    bookedSurplus,
    period,
    input,
    { nonDeductibleExpenses: ne.sida2.R13, nonTaxableIncome: ne.sida2.R14 },
    ownerPersonnummer,
  )
  const registeredForm = ne.registeredForm ?? null
  return {
    fiscalPeriod: period,
    bookedSurplus,
    ...figures,
    warnings: registeredForm ? [registeredForm.text, ...figures.warnings] : figures.warnings,
    registeredForm,
    sruBlockers: ownerPersonnummer ? ne.sruBlockers : [...ne.sruBlockers, getErrorEntry('FILING_IDENTITY_REFUSED')?.message_sv ?? 'FILING_IDENTITY_REFUSED'],
  }
}
