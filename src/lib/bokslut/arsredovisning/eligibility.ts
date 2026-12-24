import {
  isEntityType,
  preparesArsredovisning,
  requiresAuditorRegardlessOfSize,
  supportsAccountingFramework,
  supportsIxbrl,
} from '@/lib/company/entity-type'
import { k3IxbrlEnabledFor, k3IxbrlReleased } from '@/lib/bokslut/ixbrl/k3-release'
import { k3ArsredovisningReleasedFor } from './k3-release'
import { roundOre } from '@/lib/money'
import { formatCurrency, formatDate } from '@/lib/utils'
import type {
  AnnualReportComplianceIssue,
  AnnualReportEligibilityResult,
  AnnualReportIssueWayOut,
  AnnualReportProfile,
  AnnualReportSizeMetrics,
} from './compliance-types'
import type { K3TransitionForYear } from '@/lib/bokslut/k3-transition/transition-service'
import type { K3FirstYearStatus } from './disclosures/types'
import type { K3DeferredTaxState, K3DeferredTaxStepAccess } from './k3-deferred-tax'
import {
  DEFERRED_TAX_ASSET_ACCOUNT,
  DEFERRED_TAX_LIABILITY_ACCOUNT,
  deferredTaxTarget,
  type DeferredTaxBalances,
} from '@/lib/bokslut/tax-provision/deferred-tax'
import { laterTaxPlanWarning } from '@/lib/bokslut/assets/building-tax'

type SizeFigure = 'employees' | 'balance_sheet_total' | 'net_revenue' | 'net_revenue_12_months'
/** Each figure a rule counts, and the limit it has to pass. */
type SizeLimit = readonly [figure: SizeFigure, limit: number]

/** ÅRL 1 kap. 3 § första stycket 4. */
const LARGE_COMPANY_LIMITS: readonly SizeLimit[] = [['employees', 50], ['balance_sheet_total', 40_000_000], ['net_revenue_12_months', 80_000_000]]

/**
 * BFNAR 2016:10 (K2) punkt 1.1C. Neither it nor its comment says that the
 * sales of a longer or shorter year are counted for twelve months, so they
 * are counted as they are reported.
 */
const K2_RELIEF_LIMITS: readonly SizeLimit[] = [['employees', 3], ['balance_sheet_total', 1_500_000], ['net_revenue', 3_000_000]]

function issue(
  code: string,
  message: string,
  remediation?: string,
): AnnualReportComplianceIssue {
  return { code, severity: 'error', section: 'scope', message, remediation }
}

/**
 * Whether a limit was exceeded in both of the years before the report's. A
 * year at or under it settles that, whatever the other year was; null when
 * the answer rests on a figure that is not known.
 */
function exceededInBothYears(metrics: AnnualReportSizeMetrics, [figure, limit]: SizeLimit): boolean | null {
  const years = [metrics.previous?.[figure] ?? null, metrics.earlier?.[figure] ?? null]
  if (years.some((amount) => amount !== null && amount <= limit)) return false
  return years.includes(null) ? null : true
}

/**
 * Whether more than one limit was exceeded, the same ones in both years:
 * "samma två gränsvärden överskrids två år i rad" (BFNAR 2006:11 exempel 2),
 * and K2 punkt 1.1C with its comment. Null when that is not known.
 */
function exceedsMoreThanOne(metrics: AnnualReportSizeMetrics, limits: readonly SizeLimit[]): boolean | null {
  const answers = limits.map((limit) => exceededInBothYears(metrics, limit))
  if (answers.filter((answer) => answer !== false).length <= 1) return false
  return answers.filter((answer) => answer === true).length > 1 ? true : null
}

/**
 * ÅRL 1 kap. 3 § första stycket 4 and 5: by size, a större företag exceeded
 * more than one of the limits in each of the two räkenskapsår before the
 * report's, and every other company is a mindre företag (listed securities
 * are read from the profile). A company in its first räkenskapsår
 * (`firstYear`) has no earlier year and is a mindre företag; any other year
 * Accounted does not hold is unknown.
 */
function sizeClassification(
  metrics: AnnualReportSizeMetrics,
  firstYear: boolean,
): AnnualReportEligibilityResult['size_classification'] {
  if (!metrics.previous && firstYear) return 'smaller'
  const larger = exceedsMoreThanOne(metrics, LARGE_COMPANY_LIMITS)
  if (larger === null) return 'unknown'
  return larger ? 'larger' : 'smaller'
}

function reliefClassification(
  metrics: AnnualReportSizeMetrics,
): AnnualReportEligibilityResult['k2_relief_rule'] {
  if (!metrics.previous) return 'eligible'
  const exceeds = exceedsMoreThanOne(metrics, K2_RELIEF_LIMITS)
  if (exceeds === null) return 'unknown'
  return exceeds ? 'not_eligible' : 'eligible'
}

/** Older onboarding could begin with a year before the company was registered. Whatever is saved on the year keeps it from being removed, so this is said before anything is asked for it. */
export const NO_COMPANY_THAT_YEAR = 'Fanns inte företaget då? Ta bort räkenskapsåret under Inställningar > Bokföring och skatt > Räkenskapsår.'

/**
 * What limits that are still open (exceedsMoreThanOne null) wait for, and
 * what gives it: one year at a time, the latest first, and only a figure
 * that can settle them.
 */
function missingSizeFigure(
  metrics: AnnualReportSizeMetrics,
  limits: readonly SizeLimit[],
  framework: 'k2' | 'k3',
): { reason: string; remediation: string } {
  const { previous, earlier } = metrics
  if (!previous) return NO_PREVIOUS_YEAR
  const open = limits.filter((limit) => exceededInBothYears(metrics, limit) === null)
  const year = open.some(([figure]) => previous[figure] === null) ? previous : earlier
  if (!year) {
    return {
      reason: `Räkenskapsåret före ${previous.name} finns inte i Accounted`,
      remediation: `Bokför eller SIE-importera räkenskapsåret före ${previous.name} i Accounted. Var ${previous.name} företagets första räkenskapsår? Rätta då dess startdatum till dagen då företaget registrerades, under Inställningar > Bokföring och skatt > Räkenskapsår. Är det redan rätt, eller går det inte att ändra, kontakta supporten så hjälper vi dig.`,
    }
  }
  // K2 prints comparison figures the person states in place of the books', once the year is closed (comparison-figures.ts).
  const stated = framework === 'k2' && year === previous && year.is_closed ? ', eller ange dess jämförelsetal' : ''
  const reopened = year.is_closed ? '; ett klarmarkerat år öppnas igen under Inställningar > Bokföring och skatt > Räkenskapsår' : ''
  switch (year.gap) {
    case 'empty':
      return {
        reason: `Räkenskapsåret ${year.name} saknar bokföring i Accounted`,
        remediation: `Bokför eller SIE-importera räkenskapsåret ${year.name} i Accounted${stated}${reopened}. ${NO_COMPANY_THAT_YEAR}`,
      }
    case 'opening_balances': {
      // Nothing happened in the year, or its bookkeeping is somewhere else: the medelantal tells which (sizeYear in build-data.ts).
      const books = `räkenskapsåret ${year.name} eller importera det med verifikationer i Accounted${stated}${reopened}.`
      return {
        reason: `Räkenskapsåret ${year.name} har bara ingående balanser i Accounted`,
        remediation:
          year.employees === null
            ? `Ange antalet under Medelantal anställda i årsredovisningen för ${year.name}, också om det är 0. Finns årets bokföring någon annanstans: bokför ${books}`
            : `Bokför ${books}`,
      }
    }
    case 'unreadable':
      return {
        reason: `Siffrorna för räkenskapsåret ${year.name} kunde inte läsas`,
        // Read again on every page load (model.ts builds the report on each read).
        remediation: 'Ladda om sidan så läses siffrorna igen. Kontakta supporten om felet kvarstår.',
      }
    case null:
      return {
        reason: `Medelantalet anställda för räkenskapsåret ${year.name} är inte känt`,
        remediation: `Ange antalet under Medelantal anställda i årsredovisningen för ${year.name}, eller lägg in alla som var anställda då i Löner.`,
      }
  }
}

/**
 * Only a year with no previous year in Accounted can be the company's first
 * (k3-first-year.ts k3FirstYearStatus), so only this text offers that answer.
 */
const NO_PREVIOUS_YEAR = {
  reason: 'Föregående räkenskapsår finns inte i Accounted',
  remediation:
    'Är det här bolagets första räkenskapsår, ange i avsnittet Omfattning och regelverk att bolaget inte har upprättat någon tidigare årsredovisning. Annars bokför eller SIE-importera föregående räkenskapsår i Accounted, så att jämförelsetalen och storleken kan tas fram.',
}

/** Why it is not known whether the company is a större företag (AR-K2-SIZE-UNKNOWN, AR-K3-SIZE-UNKNOWN), and what settles it. */
function openSizeClass(metrics: AnnualReportSizeMetrics, framework: 'k2' | 'k3'): [message: string, remediation: string] {
  const { reason, remediation } = missingSizeFigure(metrics, LARGE_COMPANY_LIMITS, framework)
  const consequence = framework === 'k2' ? 'Större företag får inte tillämpa K2.' : 'Accounteds K3-dokument omfattar bara mindre företag.'
  return [
    `${reason}, så det går inte att avgöra om bolaget är ett större företag: gränsvärdena i ÅRL 1 kap. 3 § gäller vart och ett av de två räkenskapsåren före det här. ${consequence}`,
    remediation,
  ]
}

/** Why it is not known whether K2 punkt 1.1C spares the company punkt 1.1B, which it answered yes to, and what settles it. */
function openReliefRule(metrics: AnnualReportSizeMetrics): [message: string, remediation: string] {
  const { reason, remediation } = missingSizeFigure(metrics, K2_RELIEF_LIMITS, 'k2')
  return [
    `${reason}, så det går inte att avgöra om lättnadsregeln i K2 punkt 1.1C gäller: gränsvärdena i den gäller vart och ett av de två räkenskapsåren före det här. Med svaret om byggnader eller uppskjuten skatteskuld får bolaget tillämpa K2 bara om regeln gäller.`,
    remediation,
  ]
}

const ANSWER_IN_SCOPE = 'Besvara frågan i avsnittet Omfattning och regelverk.'

function requireAnswer(
  issues: AnnualReportComplianceIssue[],
  value: boolean | null,
  code: string,
  label: string,
): void {
  if (value === null) {
    issues.push(
      issue(
        code,
        `${label} är inte besvarad.`,
        ANSWER_IN_SCOPE,
      ),
    )
  }
}

const GROUP_SIZE_OPEN = 'Koncernens storlek är inte angiven.'
const CONSOLIDATION_OPEN = 'Det är inte angivet om koncernredovisning upprättas.'

/**
 * The moderföretag answers, read once for K2 and K3: whether the company is
 * a moderföretag (ÅRL 1 kap. 4 §), whether its group is a större koncern
 * (ÅRL 1 kap. 3 § första stycket 6 and 7) and whether it prepares
 * koncernredovisning (ÅRL 7 kap.). The group's answers are read only for a
 * moderföretag, and one not given is open, never a no. A group size of
 * 'none' is no size for a moderföretag: no form offers it, and step 1 shows
 * it with no size chosen (CompanyStep). K3 asks again; K2 reads it as given.
 */
function parentCompanyAnswers(profile: AnnualReportProfile) {
  const parent = profile.is_parent_company === true
  return {
    groupSizeOpen: parent && profile.parent_group_size === null,
    groupSizeNone: parent && profile.parent_group_size === 'none',
    consolidationOpen: parent && profile.prepares_consolidated_accounts === null,
    largerGroup: parent && profile.parent_group_size === 'large',
    consolidates: parent && profile.prepares_consolidated_accounts === true,
  }
}

function usesNewK2Restrictions(periodStart: string, periodEnd: string): boolean {
  if (periodStart > '2025-12-31') return true
  return periodStart > '2025-06-30' && periodEnd >= '2026-12-31'
}

/**
 * Why a previous year that Accounted holds gives no figures of its own
 * (build-data.ts finds each): 'empty' when it holds no bookkeeping, so its
 * figures read 0 kr; 'opening_balances' when it holds only its ingående
 * balans and no SIE balance file gives the rest, so it reads as the year
 * began with a result of 0 kr; 'unreadable' when its figures, or its SIE
 * balance file, could not be read.
 */
export type PreviousYearGap = 'empty' | 'opening_balances' | 'unreadable'

/** What the K3 scope checks read from the books and the framework records (model.ts). */
export interface K3ScopeInput {
  firstYear: K3FirstYearStatus
  /** Assets that often carry temporary differences (temporaryDifferenceSignals().hints). */
  temporaryDifferenceHints: readonly string[]
  /** The deferred tax in the balance sheet against the year-end's own computation. */
  deferredTax: K3DeferredTaxState
  /**
   * The company's transition to K3 (K3 kapitel 35) as this year reads it
   * (facts.ts transition); null when none is started. Absent reads as none,
   * so a first K3 year after K2 fails closed.
   */
  transition?: Pick<
    K3TransitionForYear,
    'this_year' | 'earlier' | 'year_name' | 'committed' | 'journal_entry_id' | 'voucher_date' | 'transition_date' | 'deferred_tax_relief'
  > | null
}

export interface EvaluateAnnualReportEligibilityInput {
  entityType: string
  framework: 'k2' | 'k3'
  periodStart: string
  periodEnd: string
  profile: AnnualReportProfile
  metrics: AnnualReportSizeMetrics
  /** K3 only; absent means nothing is known, so the K3 checks fail closed. */
  k3?: K3ScopeInput
}

/**
 * A first K3 year after K2 (K3 35.3) is prepared on the company's transition
 * to K3 committed on it (K3 kapitel 35): the voucher on the year's first day
 * that makes the opening balance a K3 balance sheet (35.5-35.11, the
 * transition date of a mindre företag that does not restate its
 * comparatives being that day, 35.7 andra stycket), and the facts its note
 * states (35.31, 35.33). Not started, not booked (a storno of its voucher
 * opens it again) or made on another year, the year waits for it
 * (AR-K3-TRANSITION-MISSING); it is made in the bokslut's Kontroll step.
 * Booked, its voucher counts only on the transition date: one dated another
 * day since (an inline rättelse of its date) is no adjustment of the
 * opening balance (35.11), and the year waits for it to be reversed and the
 * transition booked again. One committed with nothing to book has no
 * voucher, and stands.
 * A transition committed on an earlier year means the company went back to
 * K2 and now applies K3 again (35.1 andra stycket), which Accounted does not
 * support: the transition is made once per company (k3_transitions).
 *
 * Null when the transition is booked for the year. The one decision behind
 * both codes: the årsredovisning blocks on it (k3ScopeIssues) and the
 * bokslut warns on it before the close (k3-first-year.ts).
 */
export function k3TransitionIssue(
  transition:
    | Pick<K3TransitionForYear, 'this_year' | 'earlier' | 'year_name' | 'committed' | 'journal_entry_id' | 'voucher_date' | 'transition_date'>
    | null
    | undefined,
): AnnualReportComplianceIssue | null {
  const firstYear = 'Föregående räkenskapsår upprättades enligt K2, så det här är första året bolaget tillämpar K3.'
  if (transition?.this_year && transition.committed) {
    if (transition.journal_entry_id === null || transition.voucher_date === transition.transition_date) return null
    const dated = transition.voucher_date ? ` daterat ${transition.voucher_date}` : ''
    const firstDay = transition.transition_date ? `, ${transition.transition_date}` : ''
    return issue(
      'AR-K3-TRANSITION-MISSING',
      `${firstYear} Övergången till K3 (K3 kapitel 35) är bokförd med ett verifikat${dated}, men övergången görs per räkenskapsårets första dag${firstDay} (K3 punkt 35.7 andra stycket). Ett verifikat med ett annat datum redovisas inte som en justering av ingående balans.`,
      'Vänd verifikatet med storno och bokför sedan övergången på nytt i bokslutet, steg Kontroll.',
    )
  }
  const otherYear = transition?.year_name ? `räkenskapsåret ${transition.year_name}` : 'ett annat räkenskapsår'
  if (transition && !transition.this_year && transition.earlier && transition.committed) {
    return issue(
      'AR-K3-FIRST-YEAR-UNSUPPORTED',
      `Föregående räkenskapsår upprättades enligt K2, men bolaget gick över till K3 redan ${otherYear}. Att tillämpa K3 på nytt efter K2 (K3 punkt 35.1 andra stycket) stöder Accounted inte: övergången till K3 görs en gång per bolag.`,
      'Upprätta årsredovisningen med redovisningskonsult eller revisor.',
    )
  }
  if (transition && !transition.this_year) {
    return issue(
      'AR-K3-TRANSITION-MISSING',
      `${firstYear} Övergången till K3 (K3 kapitel 35) är registrerad för ${otherYear}, inte för det här.`,
      'Övergången görs för det första året bolaget tillämpar K3. Ta bort den i det årets bokslut, steg Kontroll (en bokförd övergång återförs först), och gör den sedan för det här räkenskapsåret.',
    )
  }
  return issue(
    'AR-K3-TRANSITION-MISSING',
    transition
      ? `${firstYear} Övergången till K3 (K3 kapitel 35) är påbörjad men inte bokförd.`
      : `${firstYear} Övergången till K3 (K3 kapitel 35) är inte gjord för året.`,
    'Gör övergången i bokslutet, steg Kontroll, och bokför den. Ett räkenskapsår som redan är stängt öppnas först under Inställningar > Bokföring och skatt > Räkenskapsår.',
  )
}

/**
 * The scope Accounted's K3 document covers: a mindre aktiebolag (K3 for
 * större företag is not built), a first K3 year after K2 only with its
 * transition to K3 committed on it (K3 kapitel 35), and uppskjuten skatt the
 * year-end computed on the temporary differences and underskottsavdrag (K3
 * 29.14, 29.19), which is what the document's principle states
 * (k3-noter-builder.ts K3_DEFERRED_TAX_PRINCIPLE). Everything outside it
 * fails closed with a stable code; an unanswered question is a blocker,
 * never a no.
 */
function k3ScopeIssues(
  issues: AnnualReportComplianceIssue[],
  profile: AnnualReportProfile,
  size: AnnualReportEligibilityResult['size_classification'],
  k3: K3ScopeInput | undefined,
  metrics: AnnualReportSizeMetrics,
): void {
  requireAnswer(
    issues,
    profile.securities_traded_on_regulated_market,
    'AR-K3-LISTED-UNKNOWN',
    'Om värdepapper som bolaget självt har gett ut är upptagna till handel på en reglerad marknad',
  )
  requireAnswer(issues, profile.is_public_limited_company, 'AR-K3-PUBLIC-UNKNOWN', 'Om bolaget är publikt')

  if (profile.securities_traded_on_regulated_market === true || size === 'larger') {
    issues.push(
      issue(
        'AR-K3-STORRE-UNSUPPORTED',
        'Bolaget är ett större företag enligt ÅRL 1 kap. 3 §. Accounteds K3-dokument omfattar ännu bara mindre företag: ett större företag ska bland annat ha kassaflödesanalys och fler noter (ÅRL 5 kap. 25-48 §§).',
        'Upprätta årsredovisningen med redovisningskonsult eller revisor.',
      ),
    )
  } else if (size === 'unknown') {
    issues.push(issue('AR-K3-SIZE-UNKNOWN', ...openSizeClass(metrics, 'k3')))
  }

  // A moderföretag prepares koncernredovisning (ÅRL 7 kap. 1 §) unless its
  // group is a mindre koncern (7 kap. 3 §) or 7 kap. 2 or 3 a § exempts it.
  // The K3 package is the årsredovisning alone, so a moderföretag in a
  // större koncern, or one that prepares koncernredovisning by choice (K3
  // 9.1), fails closed; a moderföretag in a mindre koncern that prepares
  // none is in scope.
  requireAnswer(issues, profile.is_parent_company, 'AR-K3-PARENT-UNKNOWN', 'Om bolaget är moderföretag')
  const group = parentCompanyAnswers(profile)
  if (group.groupSizeOpen || group.groupSizeNone) {
    issues.push(issue('AR-K3-GROUP-SIZE-UNKNOWN', GROUP_SIZE_OPEN, ANSWER_IN_SCOPE))
  }
  if (group.consolidationOpen) issues.push(issue('AR-K3-CONSOLIDATION-UNKNOWN', CONSOLIDATION_OPEN, ANSWER_IN_SCOPE))
  if (group.largerGroup || group.consolidates) {
    issues.push(
      issue(
        'AR-K3-CONSOLIDATION-UNSUPPORTED',
        group.largerGroup
          ? 'Bolaget är moderföretag i en större koncern och ska därför upprätta koncernredovisning (ÅRL 7 kap. 1 och 3 §§), om det inte omfattas av undantagen i 7 kap. 2 eller 3 a §. Accounteds K3-paket omfattar bara årsredovisningen: det tar varken fram koncernredovisningen eller den not som undantaget i 7 kap. 2 § kräver.'
          : 'Bolaget upprättar koncernredovisning, och Accounteds K3-paket omfattar bara årsredovisningen: koncernredovisningen (ÅRL 7 kap.) tas inte fram.',
        'Upprätta årsredovisningen med redovisningskonsult eller revisor.',
      ),
    )
  }

  const firstYear = k3?.firstYear ?? 'unknown'
  if (firstYear === 'after_k2') {
    const transitionIssue = k3TransitionIssue(k3?.transition ?? null)
    if (transitionIssue) issues.push(transitionIssue)
  } else if (firstYear === 'unknown') {
    issues.push(
      issue(
        'AR-K3-FIRST-YEAR-UNKNOWN',
        'Det går inte att avgöra om det här är första året bolaget tillämpar K3.',
        'Ange i avsnittet Omfattning och regelverk vilket regelverk föregående årsredovisning upprättades enligt, eller att bolaget inte har upprättat någon tidigare.',
      ),
    )
  }

  deferredTaxIssues(issues, profile, k3)
}

/** A net deferred tax in words: positive is a skatteskuld, negative a skattefordran. */
function netDeferredTax(amount: number): string {
  if (amount > 0) return `skatteskuld ${formatCurrency(amount)}`
  if (amount < 0) return `skattefordran ${formatCurrency(-amount)}`
  return formatCurrency(0)
}

/** Whether both balance sheet posts for deferred tax hold a balance. */
function bothDeferredTaxPosts({ liability, asset }: DeferredTaxBalances): boolean {
  return Math.abs(liability) >= 0.005 && Math.abs(asset) >= 0.005
}

/** The balance sheet's deferred tax in words: each post when both hold a balance, else the net. */
function balanceSheetDeferredTax(posts: DeferredTaxBalances): string {
  return bothDeferredTaxPosts(posts)
    ? `skattefordran ${formatCurrency(posts.asset)} och skatteskuld ${formatCurrency(posts.liability)}`
    : netDeferredTax(roundOre(posts.liability - posts.asset))
}

/**
 * Whether each balance sheet post holds what the year-end's posting leaves
 * on it for the computation (deferredTaxTarget): the deferred tax net on one
 * post, as K3 29.32 has it where the company has a legal right of offset.
 * So the net is what is compared, and a balance on both posts never holds,
 * even where the two net to the computation.
 */
function holdsComputedDeferredTax(state: K3DeferredTaxState): boolean {
  const target = deferredTaxTarget(state.computed)
  return (
    Math.abs(roundOre(state.balanceSheet.liability - target.liability)) < 0.005 &&
    Math.abs(roundOre(state.balanceSheet.asset - target.asset)) < 0.005
  )
}

/** Where the year-end takes the year's deferred tax: the step, and its inputs. */
const DEFERRED_TAX_STEP = 'under Uppskjuten skatt i steget Dispositioner i bokslutet för året'

/** How the deferred tax of a balansdag is measured, in K3's terms. */
const DEFERRED_TAX_MEASURE =
  'Uppskjuten skatt redovisas på de temporära skillnaderna och underskottsavdragen på balansdagen (K3 29.14, 29.17-29.19), med de skattesatser som är beslutade före balansdagen (29.25)'

/**
 * The way to the deferred tax step from where the year stands, gate by gate
 * in the order they open, each with who can open it, as the code lets them:
 * the company lock date first (the settings route takes an owner or admin;
 * the reopen of a year closed with a bokslut refuses while the lock date
 * covers the year's end, fiscal_year_reopen_snapshot), then the year under
 * Räkenskapsår (FiscalYearsManager.tsx: Öppna igen for a year closed with a
 * bokslut, the owner only, reopen_closed_fiscal_year; Öppna igen for a year
 * marked as closed in an earlier program and Lås upp for a locked year, an
 * owner or admin), then the step, and after a reopen the bokslut again,
 * since the reopen reverses it. The way out is the first of them.
 */
function throughTheStep(
  access: K3DeferredTaxStepAccess,
  step: string,
): { remediation: string; wayOut: AnnualReportIssueWayOut } {
  const parts: string[] = []
  if (access.lockedThrough) {
    parts.push(
      `Företagets bokföringslås (Bokföring låst t.o.m. ${formatDate(access.lockedThrough)}) täcker räkenskapsårets sista dag, så först flyttar en ägare eller administratör låsdatumet till före den dagen under Inställningar, Bokföring. Med automatisk låsning på kan låsdatumet flyttas fram igen nästa natt.`,
    )
  }
  if (access.year === 'closed') {
    parts.push('Bokslutet för räkenskapsåret är gjort, och bara företagets ägare eller en administratör på redovisningsbyrån kan öppna året igen, med Öppna igen under Inställningar, Räkenskapsår.')
  } else if (access.year === 'marked_closed') {
    parts.push('Räkenskapsåret är markerat som avslutat i ett tidigare program, och en ägare eller administratör öppnar det igen med Öppna igen under Inställningar, Räkenskapsår.')
  } else if (access.year === 'locked') {
    parts.push('Räkenskapsåret är låst, och en ägare eller administratör låser upp det med Lås upp under Inställningar, Räkenskapsår.')
  }
  parts.push(step)
  if (access.year === 'closed') parts.push('Gör sedan bokslutet för året igen.')
  return {
    remediation: parts.join(' '),
    wayOut: access.lockedThrough
      ? 'lock_date'
      : access.year === 'locked'
        ? 'unlock_year'
        : access.year !== null
          ? 'reopen_year'
          : 'bokslut',
  }
}

/**
 * Uppskjuten skatt in a K3 year. The year-end computes it on the temporary
 * differences (K3 29.14: the carrying amount against the tax value of an
 * asset or a liability, the tax value per the balansdag, 29.17 and 29.18)
 * and the underskottsavdrag (29.19 c, at most what will probably be used,
 * 29.29), at the tax rates decided before the balansdag (29.25), a
 * skattefordran assessed again on every balansdag (29.30). The document
 * states that principle and carries the posts the balance sheet holds
 * (29.19 sista stycket), so the balance sheet is held against what the
 * year-end's step computes for the year now (k3-deferred-tax.ts), whether
 * or not the year has posted its deferred tax:
 *   - with neither the year's own posting nor inputs saved for the year,
 *     a balance on either post (an SIE or manual opening balance, a voucher
 *     booked by hand, last year's posting) or a yes to other temporary
 *     differences has nothing computed behind it: an error (29.19 a: a
 *     skatteskuld for every taxable temporary difference; only the
 *     skattefordran is held to what is probable, 29.29);
 *   - a balance sheet that is not what the computation closes at, post by
 *     post as the year-end posts it, net on one post (29.32,
 *     holdsComputedDeferredTax): an error, also when the year's posting was
 *     right when it was made and a tax plan or the inputs changed after it.
 *     The posting only decides the way back: storno and post again;
 *   - real property with no tax plan stated, in a year a plan stated now
 *     reaches, has a temporary difference nobody computed: an error. A
 *     year no plan can reach any more was declared without one, its book
 *     depreciation the deduction, and is not held to it, also once it is
 *     opened again (realPropertyAwaitingTaxPlan);
 *   - a first K3 year whose transition chose the relief in 35.27 ("En
 *     uppskjuten skatteskuld eller en uppskjuten skattefordran ... behöver
 *     inte redovisas i ingångsbalansräkningen, om uppgifterna inte kan tas
 *     fram utan oskälig kostnad") and that carries deferred tax all the same,
 *     on the balance sheet or in what the step computes: the year is outside
 *     what Accounted supports, and is not asked to compute or post its
 *     deferred tax. Whether that deferred tax goes through the
 *     result on the first balansdag (29.22: "Förändringar i uppskjuten
 *     skatteskuld eller uppskjuten skattefordran ska redovisas i
 *     resultaträkningen om inte förändringen är hänförlig till en post som
 *     redovisas i eget kapital") or against equity as a transition
 *     difference (35.11) the text does not settle.
 * Inputs that compute to nothing pass with a yes: an underskott not judged
 * usable carries no skattefordran (29.29). In a year that does not take the
 * step now, the way out names each gate and who opens it. An unanswered
 * question stays a blocker, with the hints to check. Without the K3 inputs
 * only the profile is read: AR-K3-FIRST-YEAR-UNKNOWN already fails the year
 * closed. A first K3 year after K2 is held the same way: its balance sheet
 * carries the transition's opening deferred tax as well, which the step
 * measures the year's change from (k3-deferred-tax.ts).
 */
function deferredTaxIssues(
  issues: AnnualReportComplianceIssue[],
  profile: Pick<AnnualReportProfile, 'has_other_temporary_differences'>,
  k3: Pick<K3ScopeInput, 'deferredTax' | 'temporaryDifferenceHints' | 'transition'> | undefined,
): void {
  const deferredTax = k3?.deferredTax
  const yes = profile.has_other_temporary_differences === true
  if (deferredTax) {
    // Either post counts on its own: the two can net to nothing.
    const holds = Math.abs(deferredTax.balanceSheet.liability) >= 0.005 || Math.abs(deferredTax.balanceSheet.asset) >= 0.005
    const transition = k3?.transition
    // Outside what Accounted supports, the year is not asked to compute or
    // post its deferred tax: that posting is the reading the text leaves open.
    const underRelief = Boolean(
      transition?.this_year && transition.deferred_tax_relief && (holds || Math.abs(deferredTax.computed) >= 0.005),
    )
    if (underRelief) {
      issues.push(
        issue(
          'AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED',
          `Vid övergången till K3 har lättnadsregeln i K3 punkt 35.27 valts, så ingen uppskjuten skatt redovisas i ingångsbalansräkningen. ${
            holds
              ? `Balansräkningen har ändå uppskjuten skatt (${balanceSheetDeferredTax(deferredTax.balanceSheet)}).`
              : `Bokslutet beräknar ändå uppskjuten skatt för året (${netDeferredTax(deferredTax.computed)}).`
          } K3 anger inte om den uppskjutna skatten på det första balansdagen då ska redovisas i resultaträkningen (punkt 29.22) eller direkt mot eget kapital (punkt 35.11), och ett sådant år stöder Accounted inte.`,
          'Upprätta årsredovisningen med redovisningskonsult eller revisor.',
        ),
      )
    } else if (deferredTax.basis === 'none' && (holds || yes)) {
      const { remediation, wayOut } = throughTheStep(
        deferredTax.access,
        `Ange underlaget ${DEFERRED_TAX_STEP} och spara det, även om det inte ger någon uppskjuten skatt, till exempel för att ett underskott inte bedöms kunna utnyttjas (K3 29.29). Föreslår bokslutet en förändring av den uppskjutna skatten bokför du den där.`,
      )
      issues.push({
        ...issue(
          'AR-K3-DEFERRED-TAX-NOT-COMPUTED',
          holds
            ? `Balansräkningen har uppskjuten skatt (${balanceSheetDeferredTax(deferredTax.balanceSheet)}), men bokslutet har inte beräknat årets uppskjutna skatt: året har varken en egen bokföring av uppskjuten skatt eller ett sparat underlag för uppskjuten skatt. ${DEFERRED_TAX_MEASURE}, och en uppskjuten skattefordran omprövas varje balansdag (29.30), så ett saldo från ett tidigare år, en import eller en verifikation räcker inte som underlag.`
            : 'Bolaget har angett att det har temporära skillnader utöver obeskattade reserver, men bokslutet har inte beräknat årets uppskjutna skatt: året har varken en egen bokföring av uppskjuten skatt eller ett sparat underlag för uppskjuten skatt. En uppskjuten skatteskuld redovisas för alla skattepliktiga temporära skillnader (K3 29.19 a).',
          remediation,
        ),
        way_out: wayOut,
      })
    } else if (!holdsComputedDeferredTax(deferredTax)) {
      const accounts = `Bokslutet bokför den uppskjutna skatten på konto ${DEFERRED_TAX_LIABILITY_ACCOUNT} och ${DEFERRED_TAX_ASSET_ACCOUNT}, så uppskjuten skatt på ett annat konto behöver först flyttas dit med en verifikation.`
      const { remediation, wayOut } = throughTheStep(
        deferredTax.access,
        deferredTax.basis === 'posted'
          ? `Årets uppskjutna skatt är redan bokförd i bokslutet, men saldot eller det beräkningen bygger på har ändrats efter det. Vänd bokslutets verifikation för uppskjuten skatt med storno och bokför årets uppskjutna skatt på nytt ${DEFERRED_TAX_STEP}. ${accounts}`
          : `Kontrollera underlaget ${DEFERRED_TAX_STEP} och bokför årets uppskjutna skatt där. Uppskjuten skatt som har bokförts för hand eller kommit med en SIE-import ingår i saldot och behöver också ett underlag. ${accounts}`,
      )
      issues.push({
        ...issue(
          'AR-K3-DEFERRED-TAX-MISMATCH',
          `Den uppskjutna skatten i balansräkningen (${balanceSheetDeferredTax(deferredTax.balanceSheet)}) stämmer inte med den som bokslutet beräknar för året nu (${netDeferredTax(deferredTax.computed)}). ${DEFERRED_TAX_MEASURE}, så hela beloppet behöver ett underlag i bokslutet för året.${
            bothDeferredTaxPosts(deferredTax.balanceSheet)
              ? ' Bokslutet nettoredovisar uppskjuten skattefordran och skatteskuld (K3 29.32) och bokför den uppskjutna skatten på en av posterna, så saldon på båda stämmer inte med beräkningen.'
              : ''
          }`,
          remediation,
        ),
        way_out: wayOut,
      })
    }
    if (!underRelief && deferredTax.withoutTaxPlan.length > 0) {
      issues.push(
        issue(
          'AR-K3-TAX-PLAN-MISSING',
          `Skattemässig avskrivningsplan saknas för ${deferredTax.withoutTaxPlan.join(', ')}. Utan planen är det skattemässiga värdet okänt (K3 29.15 och 29.17), så den uppskjutna skatten på den temporära skillnaden mot det redovisade värdet kan inte beräknas (29.14 och 29.19).`,
          (deferredTax.basis === 'posted'
            ? `Ange planen på tillgången under Anläggningstillgångar. Årets uppskjutna skatt är redan bokförd utan tillgången, så vänd sedan bokslutets verifikation för uppskjuten skatt med storno och bokför årets uppskjutna skatt på nytt ${DEFERRED_TAX_STEP}.`
            : `Ange planen på tillgången under Anläggningstillgångar och bokför sedan årets uppskjutna skatt ${DEFERRED_TAX_STEP}.`)
            + ' En plan som anges efter att räkenskapsåret har stängts, låsts eller hamnat bakom låsdatumet gäller först från ett senare räkenskapsår.',
        ),
      )
    }
    // A plan stated that applies from a later year: the year is computed
    // without it, which may be what the company meant. Said, never a block.
    if (!underRelief && deferredTax.laterTaxPlan.length > 0) {
      issues.push({
        code: 'AR-K3-TAX-PLAN-LATER-YEAR',
        severity: 'warning',
        section: 'scope',
        message: laterTaxPlanWarning(deferredTax.laterTaxPlan),
      })
    }
  }
  if (profile.has_other_temporary_differences === null) {
    const hints = k3?.temporaryDifferenceHints ?? []
    issues.push(
      issue(
        'AR-K3-TEMPORARY-DIFFERENCES-UNKNOWN',
        'Det är inte besvarat om bolaget har temporära skillnader utöver obeskattade reserver, till exempel skillnader mellan bokförda och skattemässiga värden på byggnader (K3 kapitel 29).'
          + (hints.length > 0 ? ` Att kontrollera: ${hints.join('; ')}.` : ''),
        'Besvara frågan i avsnittet Omfattning och regelverk.',
      ),
    )
  }
}

/**
 * The K3 årsredovisning's findings on the year's uppskjuten skatt
 * (deferredTaxIssues), as a list: the one decision behind them. The
 * årsredovisning blocks on it (k3ScopeIssues) and the bokslut warns on it
 * before the close (k3-deferred-tax.ts, loadK3DeferredTaxRefusals).
 */
export function k3DeferredTaxIssues(
  profile: Pick<AnnualReportProfile, 'has_other_temporary_differences'>,
  k3: Pick<K3ScopeInput, 'deferredTax' | 'temporaryDifferenceHints' | 'transition'>,
): AnnualReportComplianceIssue[] {
  const issues: AnnualReportComplianceIssue[] = []
  deferredTaxIssues(issues, profile, k3)
  return issues
}

/**
 * Evaluate framework and current Accounted filing support. The function is
 * deliberately conservative: missing legal facts produce blockers instead
 * of being treated as false.
 */
export function evaluateAnnualReportEligibility(
  input: EvaluateAnnualReportEligibilityInput,
): AnnualReportEligibilityResult {
  const issues: AnnualReportComplianceIssue[] = []
  const profile = input.profile
  // K3 asks whether a year with no previous year in Accounted is the
  // company's first (the answer on the previous årsredovisning, k3-first-year.ts
  // k3FirstYearStatus: new_company); K2 does not ask, and reads every such
  // year as a first year.
  const size = sizeClassification(input.metrics, input.framework === 'k2' || input.k3?.firstYear === 'new_company')
  const relief = reliefClassification(input.metrics)

  // The form's profile says whether the product prepares an årsredovisning
  // for it; an unknown form is a blocker, never an aktiebolag by default.
  if (!isEntityType(input.entityType) || !preparesArsredovisning(input.entityType)) {
    issues.push(
      issue(
        'AR-SCOPE-ENTITY',
        'Accounteds årsredovisningsflöde stöder inte den här företagsformen ännu.',
        'Använd rätt årsboksluts- eller deklarationsflöde för företagsformen.',
      ),
    )
  } else {
    // An ekonomisk förening prepares an årsredovisning every year (BFL 6 kap.
    // 1 §) with medlemsinsatser and förlagsinsatser as separate posts under
    // bundet eget kapital (ÅRL 3 kap. 10 b §), the ÅRL 6 kap. 3 § member
    // disclosures, a föreningsstämma instead of an årsstämma (EFL 6 kap.) and
    // a mandatory revisionsberättelse (EFL 8 kap. 1 §). The K2 document
    // carries all of that; the K3 equity statement is still shaped for the
    // aktiebolag, so K3 fails closed for the form.
    if (input.framework === 'k3' && !supportsAccountingFramework(input.entityType, 'K3')) {
      issues.push(
        issue(
          'AR-SCOPE-ENTITY-FRAMEWORK',
          'Accounteds K3-dokument för ekonomisk förening är inte färdigt: förändringen i eget kapital följer aktiebolagets uppställning.',
          'Välj K2 (BFNAR 2016:10) om föreningen är ett mindre företag, annars upprätta K3-årsredovisningen med hjälp av redovisningskonsult eller revisor.',
        ),
      )
    }
    // An unanswered profile (null) is not an answer: the form always needs
    // the revisionsberättelse, so only an explicit true clears the check.
    if (requiresAuditorRegardlessOfSize(input.entityType) && profile.auditor_report_required !== true) {
      issues.push(
        issue(
          'AR-AUDITOR-REQUIRED-FORENING',
          'En ekonomisk förening ska alltid ha minst en revisor och revisionsberättelsen är en del av årsredovisningspaketet (EFL 8 kap. 1 §, ÅRL 8 kap. 3 §).',
          'Markera att revisionsberättelse krävs i grunduppgifterna.',
        ),
      )
    }
  }

  requireAnswer(
    issues,
    profile.is_in_liquidation,
    'AR-SCOPE-LIQUIDATION-UNKNOWN',
    'Om bolaget är i likvidation',
  )
  if (profile.is_in_liquidation) {
    issues.push(
      issue(
        'AR-SCOPE-LIQUIDATION',
        'Årsredovisningar under likvidation kräver särskilda värderings- och uppställningsregler som Accounted ännu inte stöder.',
        'Upprätta årsredovisningen med hjälp av redovisningskonsult eller revisor.',
      ),
    )
  }

  if (input.framework === 'k2') {
    requireAnswer(
      issues,
      profile.is_public_limited_company,
      'AR-K2-PUBLIC-UNKNOWN',
      'Om bolaget är publikt',
    )
    requireAnswer(
      issues,
      profile.securities_traded_on_regulated_market,
      'AR-K2-LISTED-UNKNOWN',
      'Om värdepapper som bolaget självt har gett ut är upptagna till handel på en reglerad marknad',
    )
    requireAnswer(
      issues,
      profile.is_parent_company,
      'AR-K2-PARENT-UNKNOWN',
      'Om bolaget är moderföretag',
    )

    if (profile.is_public_limited_company) {
      issues.push(issue('AR-K2-PUBLIC', 'Publika aktiebolag får inte tillämpa K2.', 'Välj K3.'))
    }
    if (profile.securities_traded_on_regulated_market) {
      issues.push(
        issue('AR-K2-LISTED', 'Noterade företag är större företag och får inte tillämpa K2.', 'Välj K3.'),
      )
    }
    if (size === 'larger') {
      issues.push(issue('AR-K2-LARGE', 'Bolaget klassificeras som ett större företag enligt ÅRL.', 'Välj K3.'))
    }
    if (size === 'unknown') {
      issues.push(issue('AR-K2-SIZE-UNKNOWN', ...openSizeClass(input.metrics, 'k2')))
    }
    const group = parentCompanyAnswers(profile)
    if (group.groupSizeOpen) {
      issues.push(issue('AR-K2-GROUP-SIZE-UNKNOWN', GROUP_SIZE_OPEN))
    }
    if (group.consolidationOpen) {
      issues.push(issue('AR-K2-CONSOLIDATION-UNKNOWN', CONSOLIDATION_OPEN))
    }
    if (group.largerGroup) {
      issues.push(issue('AR-K2-LARGE-GROUP', 'Moderföretag i en större koncern får inte tillämpa K2.', 'Välj K3.'))
    }
    if (group.consolidates) {
      issues.push(
        issue(
          'AR-K2-CONSOLIDATED',
          'Ett moderföretag som upprättar koncernredovisning får inte upprätta årsredovisningen enligt K2.',
          'Välj K3.',
        ),
      )
    }

    if (usesNewK2Restrictions(input.periodStart, input.periodEnd)) {
      const restrictedFacts: Array<{
        value: boolean | null
        unknownCode: string
        blockedCode: string
        label: string
      }> = [
        {
          value: profile.has_foreign_branch,
          unknownCode: 'AR-K2-FOREIGN-BRANCH-UNKNOWN',
          blockedCode: 'AR-K2-FOREIGN-BRANCH',
          label: 'filial i utlandet',
        },
        {
          value: profile.has_crypto_assets,
          unknownCode: 'AR-K2-CRYPTO-UNKNOWN',
          blockedCode: 'AR-K2-CRYPTO',
          label: 'kryptotillgångar som omfattas av K2-begränsningen',
        },
        {
          value: profile.has_share_based_payments,
          unknownCode: 'AR-K2-SHARE-PAYMENT-UNKNOWN',
          blockedCode: 'AR-K2-SHARE-PAYMENT',
          label: 'aktierelaterade ersättningar',
        },
        {
          value: profile.has_convertible_debt,
          unknownCode: 'AR-K2-CONVERTIBLE-UNKNOWN',
          blockedCode: 'AR-K2-CONVERTIBLE',
          label: 'emitterade sammansatta finansiella instrument',
        },
      ]
      for (const fact of restrictedFacts) {
        requireAnswer(issues, fact.value, fact.unknownCode, `Om bolaget har ${fact.label}`)
        if (fact.value) {
          issues.push(
            issue(
              fact.blockedCode,
              `Bolaget har ${fact.label} och får därför inte tillämpa K2 för det här räkenskapsåret.`,
              'Välj K3.',
            ),
          )
        }
      }

      if (relief !== 'eligible') {
        const fromBuildings = profile.building_revenue_share_pct !== null && profile.building_revenue_share_pct >= 75
        if (profile.building_revenue_share_pct === null) {
          issues.push(
            issue(
              'AR-K2-PROPERTY-UNKNOWN',
              'Andelen nettoomsättning från byggnader är inte angiven.',
            ),
          )
        } else if (fromBuildings && relief === 'not_eligible') {
          issues.push(
            issue(
              'AR-K2-PROPERTY',
              'Minst 75 procent av nettoomsättningen kommer normalt från byggnader och bolaget omfattas inte av lättnadsregeln.',
              'Välj K3.',
            ),
          )
        }
        requireAnswer(
          issues,
          profile.has_material_deferred_tax,
          'AR-K2-DEFERRED-TAX-UNKNOWN',
          'Om bolaget normalt har en väsentlig uppskjuten skatteskuld',
        )
        if (profile.has_material_deferred_tax && relief === 'not_eligible') {
          issues.push(
            issue(
              'AR-K2-DEFERRED-TAX',
              'Bolaget har normalt en väsentlig uppskjuten skatteskuld och omfattas inte av lättnadsregeln.',
              'Välj K3.',
            ),
          )
        }
        if (relief === 'unknown' && size !== 'unknown' && (fromBuildings || profile.has_material_deferred_tax)) {
          issues.push(issue('AR-K2-SIZE-UNKNOWN', ...openReliefRule(input.metrics)))
        }
      }
    }
  }

  if (input.framework === 'k3') {
    k3ScopeIssues(issues, profile, size, input.k3, input.metrics)
  }

  if (profile.reporting_currency !== 'SEK') {
    issues.push(
      issue(
        'AR-SCOPE-CURRENCY',
        'Accounteds årsredovisningsflöde stöder ännu endast SEK som redovisningsvaluta.',
        'Upprätta årsredovisningen i ett system som stöder euro som redovisningsvaluta.',
      ),
    )
  }

  const k2Eligible = input.framework === 'k2' && issues.every((item) => item.severity !== 'error')
  const digitalIssues = [...issues]
  if (isEntityType(input.entityType) && preparesArsredovisning(input.entityType) && !supportsIxbrl(input.entityType)) {
    digitalIssues.push(
      issue(
        'AR-DIGITAL-ENTITY',
        'Accounteds digitala Bolagsverket-flöde och iXBRL-taxonomi (K2 aktiebolag) täcker inte ekonomiska föreningar.',
        'Skriv ut PDF-paketet och lämna in årsredovisning och revisionsberättelse till Bolagsverket enligt deras anvisningar för ekonomiska föreningar.',
      ),
    )
  }
  // K3 files digitally only once its iXBRL document is switched on for every
  // company (NEXT_PUBLIC_K3_IXBRL_ENABLED). Until then the copy says what is
  // and is not possible, for the company (k3-release.ts). A released K3
  // report (the årsredovisning release flag or the company's own K3 switch,
  // for a form the K3 document covers) goes on paper, and only the switch
  // builds its iXBRL document too, so only then is the document offered: the
  // copy follows the paper and iXBRL capabilities (capabilities.ts). An
  // unreleased one points at no paper flow: paper for K3 opens with the
  // reviewed K3 document, not before. A form it does not cover (a förening)
  // is never released, so it keeps the copy every other unreleased report
  // gets.
  if (input.framework === 'k3' && !k3IxbrlReleased()) {
    digitalIssues.push(
      k3ArsredovisningReleasedFor(input.entityType, profile.company_id)
        ? issue(
            'AR-DIGITAL-FRAMEWORK',
            k3IxbrlEnabledFor(input.entityType, profile.company_id)
              ? 'Accounted lämnar ännu inte in K3-årsredovisningar digitalt. iXBRL-dokumentet går att förhandsgranska och ladda ned, men direktinlämningen av K3 är inte öppnad.'
              : 'Accounted lämnar ännu inte in K3-årsredovisningar digitalt, och inget iXBRL-dokument skapas för K3-årsredovisningar än.',
            'Lämna in årsredovisningen till Bolagsverket på papper.',
          )
        : issue(
            'AR-DIGITAL-FRAMEWORK',
            'Accounted kan ännu inte lämna in en K3-årsredovisning digitalt: K3-dokumentet finns som PDF för granskning, men inget iXBRL-dokument skapas för det än.',
            'Inlämningen av K3-årsredovisningar öppnas när K3-dokumentet har granskats och godkänts. Den som behöver lämna in innan dess gör det med ett annat program eller med hjälp av redovisningskonsult eller revisor.',
          ),
    )
  }
  if (profile.auditor_report_required === null) {
    digitalIssues.push(
      issue(
        'AR-DIGITAL-AUDIT-UNKNOWN',
        'Det är inte bekräftat om en revisionsberättelse krävs.',
        'Hämta grunduppgifter från Bolagsverket eller bekräfta uppgiften manuellt.',
      ),
    )
  } else if (profile.auditor_report_required) {
    // Supported since the revisor package: the årsredovisning goes up as
    // arsredovisning_kompletteras with the revisorspåteckning, and the
    // revisionsberättelse follows as its own handling (Bolagsverket API 2.1).
    // A roster without the revisor is a warning before and at the lock
    // (completeness.ts, AR-AUDITOR-SIGNER-MISSING), since adding the revisor
    // later takes a new lock. The påteckning's date and the opinion are known
    // only after the board signed, so the iXBRL preflight checks them, and the
    // revisor once more, at filing, not this lock-time gate.
    digitalIssues.push({
      code: 'AR-DIGITAL-AUDIT',
      severity: 'info',
      section: 'filing',
      message:
        'Revisionsberättelsen lämnas in separat: årsredovisningen laddas upp med revisorspåteckningen och revisorn meddelas att revisionsberättelsen ska kompletteras.',
      remediation:
        'Lägg till revisorn bland undertecknarna och registrera påteckningen när revisionsberättelsen har lämnats.',
    })
  }

  return {
    k2_eligible: k2Eligible,
    digital_filing_eligible: digitalIssues.every((item) => item.severity !== 'error'),
    size_classification: size,
    k2_relief_rule: relief,
    issues,
    digital_issues: digitalIssues,
  }
}

export { usesNewK2Restrictions }
