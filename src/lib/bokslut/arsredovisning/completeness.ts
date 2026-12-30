import type { ArsredovisningData } from './types'
import type { IxbrlArsredovisningInput } from '@/lib/bokslut/ixbrl/types'
import { buildBrRows, buildRrRows } from './statement-rows'
import { k2LegalFormOf } from '@/lib/bokslut/ixbrl/k2-mapper'
import type {
  AnnualReportComplianceIssue,
  AnnualReportDisclosureState,
  AnnualReportEligibilityResult,
  AnnualReportProfile,
  AnnualReportValidationResult,
  AnnualReportValidationStage,
} from './compliance-types'
import { cashFlowOmissionIssues } from './cash-flow-omission'
import { cashFlowContentIssues } from './cash-flow-content'
import { disclosureIssues } from './disclosures'
import { balanceFileEquityIssues } from './equity-specification'
import { k3ArsredovisningEnabled, k3DocumentCoversForm } from './k3-release'
import { normalizeOrgNumber } from '@/lib/company-lookup/normalize-org-number'
import {
  isEntityType,
  requiresAuditorRegardlessOfSize,
  requiresHousingKeyRatios,
  writesArsredovisningUnderEfl,
} from '@/lib/company/entity-type'
import { dividendExceedsFreeEquity } from './dividend-equity'
import { exceedsFiscalYearCap } from '@/lib/bookkeeping/validate-period-duration'
import type { ShareCapitalReconciliation } from '@/lib/bolaget/reconcile'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { signatureDate } from './signature-pages'
import { agmDateIssues, parseIsoDate } from './agm-date-checks'
import { k2PrinciplesMissing } from './note-overrides'
import { isAuditorRole } from './workflow-schemas'
import { COMPARISON_YEAR_MISSING_CODE } from './workflow-steps'
import { holdsMissingMedelantal, MEDELANTAL_UNKNOWN_REASON } from '@/lib/salary/medelantal'

function push(
  issues: AnnualReportComplianceIssue[],
  code: string,
  severity: AnnualReportComplianceIssue['severity'],
  section: AnnualReportComplianceIssue['section'],
  message: string,
  remediation?: string,
): void {
  issues.push({ code, severity, section, message, remediation })
}

/**
 * What to do about figures that come out wrong: they are the books', and
 * every read of the årsredovisning builds it again from the books (model.ts,
 * buildCanonicalAnnualReport; a locked version keeps what it froze). So the
 * correction is made in the books and shows on the next page load: there is
 * no action that builds the report again to point at.
 */
function correctInTheBooks(correction: string): string {
  return `${correction} och ladda sedan om sidan: årsredovisningen byggs om ur bokföringen varje gång den läses in.`
}

function statementRowsEqual(
  left: ArsredovisningData['resultatrakning'],
  right: ArsredovisningData['resultatrakning'],
): boolean {
  return left.length === right.length && left.every((row, index) => {
    const other = right[index]
    return (
      row.label === other.label &&
      row.semantic_key === other.semantic_key &&
      row.current === other.current &&
      row.previous === other.previous &&
      Boolean(row.is_total) === Boolean(other.is_total) &&
      Boolean(row.is_heading) === Boolean(other.is_heading) &&
      (row.indent ?? 0) === (other.indent ?? 0)
    )
  })
}

/**
 * The specification of changes in equity must tie to the balance sheet it
 * sits next to (ÅRL 6 kap. 2 § andra stycket: "jämfört med föregående års
 * balansräkning"): the books against the balance sheet (integrity_issues,
 * found when it was built), the closing total against Summa eget kapital,
 * and every column from opening to closing. A version saved before the
 * specification existed carries none and is not checked.
 */
function equitySpecificationIntegrity(report: ArsredovisningData): AnnualReportComplianceIssue[] {
  const spec = report.equity_specification
  if (!spec) return []
  const problems = [...(spec.integrity_issues ?? [])]
  const equityTotal = report.balansrakning.equity_liabilities.find(
    (row) => row.semantic_key === 'balance_sheet_equity_total',
  )?.current
  if (equityTotal !== null && equityTotal !== undefined && Math.round(equityTotal) !== spec.current.totals.closing) {
    problems.push(`Utgående eget kapital ${spec.current.totals.closing} kr, balansräkningen ${Math.round(equityTotal)} kr.`)
  }
  for (const year of [spec.current, spec.previous]) {
    if (!year) continue
    for (const post of year.posts) {
      const explained = post.opening + Object.values(post.movements).reduce((sum, amount) => sum + (amount ?? 0), 0)
      if (explained !== post.closing) problems.push(`${post.label} ${year.name} summerar inte.`)
    }
  }
  if (problems.length === 0) return []
  const issues: AnnualReportComplianceIssue[] = []
  push(
    issues,
    'AR-EQUITY-SPECIFICATION-MISMATCH',
    'error',
    'statements',
    `Specifikationen av förändringar i eget kapital stämmer inte med balansräkningen: ${problems.join(' ')}`,
    correctInTheBooks('Kontrollera bokföringen av eget kapital'),
  )
  return issues
}

export function validateStatementIntegrity(
  report: ArsredovisningData,
  ixbrl: IxbrlArsredovisningInput | null = null,
): AnnualReportComplianceIssue[] {
  const issues: AnnualReportComplianceIssue[] = []
  if (
    Math.round(report.balansrakning.total_assets * 100) !==
    Math.round(report.balansrakning.total_equity_liabilities * 100)
  ) {
    push(
      issues,
      'AR-BALANCE-MISMATCH',
      'error',
      'statements',
      'Balansräkningen balanserar inte i årsredovisningen.',
    )
  }

  const incomeStatementResult = (
    report.resultatrakning.find(
      (row) => row.semantic_key === 'income_statement_result' && row.current !== null,
    )
    ?? report.resultatrakning.find(
      (row) => row.label === 'Årets resultat' && row.current !== null,
    )
  )?.current ?? undefined
  const visibleBalanceSheetResult = (
    report.balansrakning.equity_liabilities.find(
      (row) => row.semantic_key === 'balance_sheet_current_year_result' && row.current !== null,
    )
    ?? report.balansrakning.equity_liabilities.find(
      (row) => row.label === 'Årets resultat' && row.current !== null,
    )
  )?.current ?? undefined
  const dispositionResult =
    report.forvaltningsberattelse.resultatdisposition_amounts.current_year_result
  if (incomeStatementResult === undefined || visibleBalanceSheetResult === undefined) {
    push(
      issues,
      'AR-RESULT-MISSING',
      'error',
      'statements',
      'Resultat- eller balansräkningen saknar raden Årets resultat.',
    )
  } else if (
    Math.round(incomeStatementResult * 100) !== Math.round(visibleBalanceSheetResult * 100) ||
    Math.round(incomeStatementResult * 100) !== Math.round(dispositionResult * 100)
  ) {
    push(
      issues,
      'AR-RESULT-MISMATCH',
      'error',
      'statements',
      'Årets resultat i resultaträkningen stämmer inte med årets resultat i balansräkningen.',
      'Kontrollera att årsredovisningen innehåller bokslutsdispositioner och skatt före resultatstängningen.',
    )
  }

  issues.push(...equitySpecificationIntegrity(report))

  if (
    report.resultatrakning.length === 0 ||
    report.balansrakning.assets.length === 0 ||
    report.balansrakning.equity_liabilities.length === 0
  ) {
    push(
      issues,
      'AR-STATEMENTS-EMPTY',
      'error',
      'statements',
      'Resultat- eller balansräkningen saknar rader.',
    )
  }

  if (ixbrl) {
    // Rendered in the company's equity layout, as the PDF rows were: the
    // aktiebolag layout would put an Aktiekapital row against a förening's
    // Medlemsinsatser and fail every K2 förening.
    // A K3 report's rows carry K3's own posts (k3-presentation.ts): the
    // iXBRL rows are rebuilt the same way, or a K3 document would be checked
    // against K2-shaped rows.
    const ixbrlMapping = {
      rr: ixbrl.rr,
      br: ixbrl.br,
      totals: ixbrl.totals,
      legalForm: k2LegalFormOf(report.company.entity_type),
      ...(report.accounting_framework === 'k3' ? { presentation: 'k3' as const } : {}),
    }
    const ixbrlIncomeRows = buildRrRows(ixbrlMapping)
    const ixbrlBalanceRows = buildBrRows(ixbrlMapping)
    if (
      !statementRowsEqual(report.resultatrakning, ixbrlIncomeRows) ||
      !statementRowsEqual(report.balansrakning.assets, ixbrlBalanceRows.assets) ||
      !statementRowsEqual(
        report.balansrakning.equity_liabilities,
        ixbrlBalanceRows.equityLiabilities,
      )
    ) {
      push(
        issues,
        'AR-IXBRL-STATEMENT-MISMATCH',
        'error',
        'statements',
        'Beloppen i PDF-underlaget och iXBRL-underlaget stämmer inte överens.',
        // Both are drawn from one build of the books (model.ts passes the
        // report to buildIxbrlInput): a difference comes from how Accounted
        // renders them, so the fix is Accounted's, not the books'.
        'Båda underlagen byggs ur samma bokföring, så skillnaden är ett fel i Accounted. Kontakta supporten.',
      )
    }
  }
  return issues
}

/**
 * ABL 25 kap. 13 §: eget kapital below half the registered aktiekapital obliges
 * the board to draw up a kontrollbalansräkning, and the årsredovisning must say
 * that one has been or should be drawn up (swedish-financial-reporting: in
 * förvaltningsberättelsen; under K2 in the note on väsentliga händelser efter
 * räkenskapsårets slut when drawn up after balansdagen, punkt 18.22; K3 punkt
 * 3.11).
 *
 * A warning, never the kontrollbalans_required flag: whether and when the board
 * drew one up is not in the books, and the flag prints "upprättats under
 * räkenskapsåret", which is false for one drawn up after balansdagen (feedback
 * seq 740922). Keyed on the balance sheet's own Aktiekapital post (2080-2081,
 * the registered capital): without one there is no aktiekapital to test.
 */
function kontrollbalansIssues(report: ArsredovisningData): AnnualReportComplianceIssue[] {
  const rows = report.balansrakning.equity_liabilities
  const shareCapital = rows.find((row) => row.semantic_key === 'balance_sheet_share_capital')?.current ?? null
  const equity = rows.find((row) => row.semantic_key === 'balance_sheet_equity_total')?.current ?? null
  if (shareCapital === null || equity === null || shareCapital <= 0) return []
  // Below half, compared in öre: exactly half is not below.
  if (Math.round(equity * 100) * 2 >= Math.round(shareCapital * 100)) return []
  const kr = (amount: number) => `${amount.toLocaleString('sv-SE', { maximumFractionDigits: 0 })} kr`
  const issues: AnnualReportComplianceIssue[] = []
  push(
    issues,
    'AR-EQUITY-BELOW-HALF-SHARE-CAPITAL',
    'warning',
    'management_report',
    `Eget kapital enligt balansräkningen (${kr(equity)}) understiger hälften av det registrerade aktiekapitalet (${kr(shareCapital)}). Styrelsen ska då upprätta en kontrollbalansräkning (ABL 25 kap. 13 §).`,
    report.accounting_framework === 'k3'
      ? 'Upplys i förvaltningsberättelsen om att en kontrollbalansräkning har upprättats eller ska upprättas (K3 punkt 3.11).'
      : 'Upplys i förvaltningsberättelsen om att en kontrollbalansräkning har upprättats eller ska upprättas. Har den upprättats efter balansdagen lämnas upplysningen i not om väsentliga händelser efter räkenskapsårets slut (K2 punkt 18.22).',
  )
  return issues
}

/**
 * A year with no closing entry yet: the balance sheet shows Årets resultat
 * from the income statement (build-data, result_pending_close), so the
 * statements tie and a preview is not reported as broken. The figures are
 * the books as they stand: bokslut entries not booked yet, and the close's
 * own revaluation of foreign-currency items at balansdagen, still change
 * them, and the issue says so. The year still has to be closed before the
 * report is locked: a warning while drafting, an error from the signing
 * stage on (the result is never filed unbooked).
 */
function openYearIssues(
  report: ArsredovisningData,
  stage: AnnualReportValidationStage,
): AnnualReportComplianceIssue[] {
  const pending = report.result_pending_close
  if (!pending) return []
  const kr = (amount: number) => `${amount.toLocaleString('sv-SE', { maximumFractionDigits: 0 })} kr`
  const carriedIn = Math.round(pending.carried_in) !== 0
    ? ` Saldot på konto 2099 vid årets ingång (${kr(pending.carried_in)}) är ett tidigare års resultat och visas som Balanserat resultat.`
    : ''
  const issues: AnnualReportComplianceIssue[] = []
  push(
    issues,
    'AR-YEAR-NOT-CLOSED',
    stage === 'draft' ? 'warning' : 'error',
    'statements',
    `Räkenskapsåret är inte avslutat i bokföringen: årets resultat (${kr(pending.result)}) står kvar på resultatkontona. Balansräkningen visar det som Årets resultat, så att den går ihop. Siffrorna är preliminära: bokslutstransaktioner som inte är bokförda än (till exempel avskrivningar, periodiseringar, bokslutsdispositioner och skatt) och bokslutets omräkning av poster i utländsk valuta på balansdagen ändrar dem.${carriedIn}`,
    stage === 'draft'
      ? 'Inget att rätta i årsredovisningen. Bokför bokslutstransaktionerna och genomför bokslutet innan årsredovisningen låses för underskrift.'
      : correctInTheBooks('Bokför bokslutstransaktionerna, genomför bokslutet för räkenskapsåret'),
  )
  return issues
}

/**
 * The years of the flerårsöversikt the person stated (flerarsoversikt-years.ts).
 * Said every time, as for the comparison figures below: the amounts are to be
 * those of each year's own adopted report, and Accounted cannot check that.
 */
export function statedOverviewYearIssues(report: ArsredovisningData): AnnualReportComplianceIssue[] {
  const years = report.forvaltningsberattelse.flerarsoversikt.filter((row) => row.stated).map((row) => row.year)
  if (years.length === 0) return []
  const issues: AnnualReportComplianceIssue[] = []
  push(
    issues,
    'AR-OVERVIEW-STATED',
    'warning',
    'management_report',
    `Beloppen för ${years.join(' och ')} i flerårsöversikten är inskrivna för hand. Stäm av dem mot den fastställda årsredovisningen för ${years.length === 1 ? 'det året' : 'varje år'}.`,
    'Ändra eller ta bort ett inskrivet år under Flerårsöversikt.',
  )
  return issues
}

/** Where the stated comparison figures are changed, in the nine steps and on the one page. */
const STATED_COMPARISON_REMEDIATION =
  'Ändra de angivna beloppen under Jämförelsetal, eller ta bort dem så att bokföringens belopp visas.'

/**
 * K2: a comparison column the person stated (comparison-figures.ts) is
 * checked on what it prints, as the books' column is checked by the mapper:
 * its balance sheet balances and its Årets resultat is the same in both
 * statements, or the document does not hold together. And it is said, every
 * time, that the figures are to be those of last year's adopted report
 * (ÅRL 3 kap. 5 §, BFNAR 2016:10 punkt 2.12): Accounted cannot check that.
 */
export function statedComparisonIssues(report: ArsredovisningData): AnnualReportComplianceIssue[] {
  // A report built before the field existed carries no disclosures block of it.
  const stated = report.disclosures?.comparison_figures
  const year = report.previous_period?.name
  const count = stated ? Object.keys(stated).length : 0
  if (count === 0 || !year) return []
  const kr = (amount: number) => `${amount.toLocaleString('sv-SE', { maximumFractionDigits: 0 })} kr`
  const issues: AnnualReportComplianceIssue[] = []
  push(
    issues,
    'AR-COMPARISON-STATED',
    'warning',
    'statements',
    `Jämförelsetalen för ${year} är angivna för ${count} ${count === 1 ? 'post' : 'poster'} i stället för att hämtas ur bokföringen. De ska vara beloppen i den fastställda årsredovisningen för ${year}: stäm av varje post mot den.`,
    STATED_COMPARISON_REMEDIATION,
  )
  const assets = report.balansrakning.total_assets_previous
  const equityLiabilities = report.balansrakning.total_equity_liabilities_previous
  if (assets !== null && equityLiabilities !== null && assets !== equityLiabilities) {
    push(
      issues,
      'AR-COMPARISON-UNBALANCED',
      'error',
      'statements',
      `Jämförelsetalen för ${year} går inte ihop: Summa tillgångar är ${kr(assets)} men Summa eget kapital och skulder ${kr(equityLiabilities)}.`,
      STATED_COMPARISON_REMEDIATION,
    )
  }
  const incomeResult = report.resultatrakning.find((row) => row.semantic_key === 'income_statement_result')?.previous
  const balanceResult = report.balansrakning.equity_liabilities.find(
    (row) => row.semantic_key === 'balance_sheet_current_year_result',
  )?.previous
  if (
    incomeResult !== null && incomeResult !== undefined
    && balanceResult !== null && balanceResult !== undefined
    && incomeResult !== balanceResult
  ) {
    push(
      issues,
      'AR-COMPARISON-RESULT-MISMATCH',
      'error',
      'statements',
      `Årets resultat för ${year} är ${kr(incomeResult)} i resultaträkningen men ${kr(balanceResult)} i balansräkningen.`,
      STATED_COMPARISON_REMEDIATION,
    )
  }
  return issues
}

/**
 * The aktiekapital note prints the number of shares in the company settings;
 * the aktiebok holds the shares themselves (bolaget/reconcile.ts). When both
 * have a number and they differ, one of them is wrong and only a person knows
 * which: a warning, never a block. A company that keeps no aktiebok here is
 * not checked.
 */
function shareRegisterIssues(
  reconciliation: ShareCapitalReconciliation | null | undefined,
): AnnualReportComplianceIssue[] {
  if (reconciliation?.status !== 'mismatch' || reconciliation.settings_shares === null) return []
  const issues: AnnualReportComplianceIssue[] = []
  push(
    issues,
    'AR-SHARE-COUNT-REGISTER-MISMATCH',
    'warning',
    'notes',
    `Antal aktier i företagsinställningarna (${reconciliation.settings_shares.toLocaleString('sv-SE')}), som aktiekapitalnoten anger, stämmer inte med aktieboken (${reconciliation.register_shares.toLocaleString('sv-SE')}).`,
    'Kontrollera vilken uppgift som stämmer och rätta den andra under Inställningar → Företaget → Företagsuppgifter eller i aktieboken.',
  )
  return issues
}

export interface ValidateAnnualReportInput {
  report: ArsredovisningData
  profile: AnnualReportProfile
  disclosures: AnnualReportDisclosureState
  eligibility: AnnualReportEligibilityResult
  stage: AnnualReportValidationStage
  todayIso?: string
  /** The aktiebok against the settings the aktiekapital note prints; absent when the form keeps no aktiebok. */
  shareRegister?: ShareCapitalReconciliation | null
  /** The year before is not in Accounted though there was one (OverviewYearsState.previous_year_missing). */
  previousYearMissing?: boolean
}

export function validateAnnualReportCompleteness(
  input: ValidateAnnualReportInput,
): AnnualReportValidationResult {
  const { report, profile, disclosures, eligibility, stage } = input
  const issues: AnnualReportComplianceIssue[] = [...eligibility.issues]
  const todayIso = input.todayIso ?? todayIsoStockholm()
  const today = parseIsoDate(todayIso)
  const periodStart = parseIsoDate(report.fiscal_period.period_start)
  const periodEnd = parseIsoDate(report.fiscal_period.period_end)

  if (!periodStart || !periodEnd || periodStart > periodEnd) {
    push(
      issues,
      'AR-FISCAL-PERIOD-INVALID',
      'error',
      'company',
      'Räkenskapsårets start- och slutdatum är ogiltiga.',
      'Rätta räkenskapsåret i företagsinställningarna.',
    )
  } else if (exceedsFiscalYearCap(report.fiscal_period.period_start, report.fiscal_period.period_end)) {
    push(
      issues,
      'AR-FISCAL-PERIOD-TOO-LONG',
      'error',
      'company',
      'Räkenskapsåret är längre än 18 månader.',
      'Rätta räkenskapsåret innan årsredovisningen upprättas.',
    )
  }

  if (report.accounting_framework === 'k2' && !profile.k2_assessment_confirmed_at) {
    push(
      issues,
      'AR-K2-ASSESSMENT-UNCONFIRMED',
      'error',
      'scope',
      'Bedömningen att bolaget får använda K2 är inte uttryckligen bekräftad.',
      'Besvara frågorna om omfattning och regelverk och spara bedömningen.',
    )
  }

  if (!report.company.name.trim()) {
    push(issues, 'AR-COMPANY-NAME', 'error', 'company', 'Företagsnamn saknas.')
  }
  if (!normalizeOrgNumber(report.company.org_number)) {
    push(
      issues,
      'AR-COMPANY-ORGNR',
      'error',
      'company',
      'Ett giltigt organisationsnummer saknas.',
      'Komplettera företagsinställningarna.',
    )
  }
  // registered_office is the säte, never the postal town: null means the
  // company has none stored, and the report is not finalised without it.
  if (!report.company.registered_office?.trim()) {
    push(
      issues,
      'AR-COMPANY-REGISTERED-OFFICE',
      'error',
      'company',
      'Företagets registrerade säte saknas.',
      'Ange säte under Inställningar → Företaget → Företagsuppgifter. Sätet är kommunen där företaget är registrerat och kan skilja sig från orten i postadressen. Accounted hämtar det från SCB:s register när företaget skapas; här finns inget sparat, så ange det säte som är registrerat hos Bolagsverket (se bolagsordningen).',
    )
  }
  if (!report.forvaltningsberattelse.description.trim()) {
    push(issues, 'AR-MANAGEMENT-DESCRIPTION', 'error', 'management_report', 'Verksamhetsbeskrivning saknas.')
  }
  if (!report.forvaltningsberattelse.important_events.trim()) {
    push(issues, 'AR-MANAGEMENT-EVENTS', 'error', 'management_report', 'Uppgift om väsentliga händelser saknas.')
  }
  if (!report.forvaltningsberattelse.resultatdisposition.trim()) {
    push(issues, 'AR-MANAGEMENT-DISPOSITION', 'error', 'management_report', 'Styrelsens förslag till resultatdisposition saknas.')
  }
  const disposition = report.forvaltningsberattelse.resultatdisposition_amounts
  if (dividendExceedsFreeEquity(disposition.proposed_dividend, disposition.total)) {
    push(
      issues,
      'AR-DIVIDEND-EXCEEDS-EQUITY',
      'error',
      'management_report',
      'Föreslagen utdelning överstiger det fria egna kapitalet.',
      'Sänk utdelningen och kontrollera resultatdispositionen.',
    )
  }
  if (disposition.proposed_dividend > 0 && profile.dividend_prudence_confirmed !== true) {
    push(
      issues,
      'AR-DIVIDEND-PRUDENCE-UNCONFIRMED',
      'error',
      'management_report',
      'Försiktighetsregeln för föreslagen utdelning är inte bekräftad.',
      // The rule lives in the law of the form: ABL 17 kap. 3 § for an
      // aktiebolag, EFL 12 kap. 4 § for an ekonomisk förening.
      writesArsredovisningUnderEfl(report.company.entity_type)
        ? 'Bedöm föreningens konsolideringsbehov, likviditet, ställning och risker enligt 12 kap. 4 § lagen om ekonomiska föreningar.'
        : 'Bedöm bolagets kapitalbehov, likviditet, ställning och risker enligt ABL 17 kap. 3 §.',
    )
  }
  if (!profile.narrative_confirmed_at) {
    push(
      issues,
      'AR-MANAGEMENT-UNCONFIRMED',
      'error',
      'management_report',
      'Förvaltningsberättelsens texter är inte uttryckligen granskade.',
      'Granska texterna och markera dem som bekräftade.',
    )
  }
  issues.push(...kontrollbalansIssues(report))

  issues.push(...openYearIssues(report, stage))
  issues.push(...statedComparisonIssues(report))
  issues.push(...statedOverviewYearIssues(report))
  issues.push(...validateStatementIntegrity(report))
  if (
    report.previous_period &&
    (report.balansrakning.total_assets_previous === null ||
      report.balansrakning.total_equity_liabilities_previous === null)
  ) {
    push(
      issues,
      'AR-COMPARATIVE-MISSING',
      'error',
      'statements',
      'Jämförelsetal saknas trots att ett föregående räkenskapsår finns.',
    )
  }
  // A company that moved here in the middle of its life: the statements print
  // one year alone, as a first year's do, so the check says what is missing.
  // A warning like the other gaps in the comparison column (build-data.ts):
  // that there was a year before is read from the opening balances.
  if (input.previousYearMissing) {
    push(
      issues,
      COMPARISON_YEAR_MISSING_CODE,
      'warning',
      'statements',
      `Räkenskapsåret före ${report.fiscal_period.name} finns inte i Accounted, så resultaträkningen och balansräkningen visas utan jämförelsetal. ÅRL 3 kap. 5 § kräver föregående års belopp för varje post.`,
      'Importera det året från en SIE-fil, så hämtas jämförelsetalen därifrån.',
    )
  }
  if (report.noter.length === 0) {
    push(issues, 'AR-NOTES-EMPTY', 'error', 'notes', 'Årsredovisningen saknar noter.')
  }
  issues.push(...shareRegisterIssues(input.shareRegister))

  // Each confirmation is a checkbox under "Lagstadgade upplysningar" on the
  // årsredovisning page, persisted by "Spara texten". Say so: a bare "är
  // inte bekräftad" left a real user hunting for the switch (2026-08-20).
  const disclosureChecks: Array<[boolean, string, string, string]> = [
    [
      disclosures.long_term_debt_over_five_years_confirmed,
      'AR-NOTE-LONG-DEBT-UNCONFIRMED',
      'Uppgiften om långfristiga skulder som förfaller efter mer än fem år är inte bekräftad.',
      'Kryssa i "Jag har kontrollerat uppgiften" under Lagstadgade upplysningar och klicka på Spara texten.',
    ],
    [
      disclosures.securities_pledged_confirmed,
      'AR-NOTE-SECURITIES-UNCONFIRMED',
      'Uppgiften om ställda säkerheter är inte bekräftad.',
      'Kryssa i "Jag har kontrollerat ställda säkerheter" under Lagstadgade upplysningar och klicka på Spara texten.',
    ],
    [
      disclosures.contingent_liabilities_confirmed,
      'AR-NOTE-CONTINGENT-UNCONFIRMED',
      'Uppgiften om eventualförpliktelser är inte bekräftad.',
      'Kryssa i "Jag har kontrollerat eventualförpliktelser" under Lagstadgade upplysningar och klicka på Spara texten.',
    ],
    [
      disclosures.parent_company_confirmed,
      'AR-NOTE-PARENT-UNCONFIRMED',
      'Uppgiften om koncern- och moderföretagsförhållanden är inte bekräftad.',
      'Kryssa i "Jag har kontrollerat koncernförhållandet" under Lagstadgade upplysningar och klicka på Spara texten.',
    ],
  ]
  for (const [confirmed, code, message, remediation] of disclosureChecks) {
    if (!confirmed) push(issues, code, 'error', 'notes', message, remediation)
  }
  // ÅRL 5 kap. 20 §: the note owes the year's figure, and only a person has it.
  if (holdsMissingMedelantal(report.noter)) {
    push(
      issues,
      'AR-NOTE-EMPLOYEES-UNKNOWN',
      'error',
      'notes',
      `Medelantalet anställda går inte att räkna fram: ${MEDELANTAL_UNKNOWN_REASON}.`,
      'Ange antalet under Medelantal anställda, omräknat till heltid.',
    )
  }

  // K2 punkt 18.3 a: an own text of note 1 still names the law and the allmänna råd.
  if (k2PrinciplesMissing(report.noter)) {
    push(
      issues,
      'AR-NOTE-PRINCIPLES-FRAMEWORK',
      'error',
      'notes',
      'Er egen text i noten Redovisnings- och värderingsprinciper säger inte att årsredovisningen följer årsredovisningslagen och BFNAR 2016:10 (K2 punkt 18.3).',
      'Skriv in årsredovisningslagen och BFNAR 2016:10 i noten, eller återställ den automatiska texten.',
    )
  }

  // K2: the notes the books ask for and only the person can write (disclosures/k2.ts).
  if (report.k2_disclosures) issues.push(...disclosureIssues(report.k2_disclosures, 'k2'))

  if (report.accounting_framework === 'k3') {
    // The disclosure matrix (disclosures/) evaluated by the model: one error
    // per requirement that is unanswered or outside what Accounted supports.
    if (report.k3_disclosures) {
      issues.push(...disclosureIssues(report.k3_disclosures))
    } else {
      push(
        issues,
        'AR-K3-DISCLOSURES-NOT-EVALUATED',
        'error',
        'notes',
        'K3-upplysningarna har inte kontrollerats för den här årsredovisningen.',
        // Every read of the årsredovisning builds the report again and
        // evaluates the matrix (model.ts, buildCanonicalAnnualReport): a page
        // load is the way to have it checked, there is no button to rebuild.
        'Ladda om sidan så kontrolleras upplysningarna igen. Kontakta supporten om felet kvarstår.',
      )
    }
    // A comparison year read from an SIE balance file: what is left to state
    // of its changes in equity (equity-specification.ts), shown in the nine
    // steps where the rows are stated (flow/issues.ts).
    for (const issue of balanceFileEquityIssues(report.equity_specification)) {
      push(issues, issue.code, 'warning', 'statements', issue.message, issue.remediation)
    }
    // The K3 document is released only for the form it is built for (the
    // aktiebolag, k3-release.ts): for any other form it stays a
    // granskningsutkast whatever the flag says. The release reads the flag or
    // the company's own K3 switch (profile.company_id is the report's company).
    const entityType = report.company.entity_type
    if (!k3DocumentCoversForm(entityType)) {
      push(
        issues,
        'AR-K3-DRAFT-ONLY',
        'error',
        'scope',
        isEntityType(entityType) && requiresHousingKeyRatios(entityType)
          ? 'Accounteds K3-dokument är byggt för aktiebolag och ett granskningsutkast för en bostadsrättsförening: K3 kapitel 38 (nyckeltalen i förvaltningsberättelsen och kapitel 38-upplysningarna) finns ännu inte i dokumentet.'
          : 'Accounteds K3-dokument är byggt för aktiebolag och ett granskningsutkast för den här företagsformen.',
        'Upprätta den slutliga årsredovisningen med redovisningskonsult eller revisor.',
      )
    } else if (!k3ArsredovisningEnabled(profile.company_id)) {
      push(
        issues,
        'AR-K3-DRAFT-ONLY',
        'error',
        'scope',
        'Accounteds K3-dokument är ännu ett granskningsutkast och kan inte låsas som en komplett K3-årsredovisning.',
        'K3-årsredovisningen släpps när den har granskats av en redovisningskonsult. Upprätta den slutliga årsredovisningen med redovisningskonsult eller revisor tills dess.',
      )
    }
  }
  issues.push(...cashFlowOmissionIssues(report.kassaflodesanalys_omission))
  issues.push(...cashFlowContentIssues(report))

  if (stage !== 'draft') {
    if (report.signatures.length === 0) {
      push(
        issues,
        'AR-SIGNERS-MISSING',
        'error',
        'signatures',
        'De som ska skriva under för styrelsen och en eventuell vd är inte registrerade.',
      )
    }
    if (!profile.signer_roster_confirmed_at) {
      push(
        issues,
        'AR-SIGNER-ROSTER-UNCONFIRMED',
        'error',
        'signatures',
        'Det är inte bekräftat att samtliga aktuella styrelseledamöter och en eventuell vd finns med.',
        'Kontrollera namn och roller mot Bolagsverket och bekräfta undertecknarlistan.',
      )
    }
  }
  // The revisorspåteckning needs the revisor's slot in the locked version, and
  // the filing check finds it missing only after the board signed
  // (ACC-REVISOR-MISSING): then it takes a new lock and the board's
  // signatures again. Said while it can still be added, before the lock and at
  // it. A warning, not a refusal: the profile's answer can be wrong.
  if (
    stage !== 'filing' &&
    profile.auditor_report_required === true &&
    !report.signatures.some((signature) => isAuditorRole(signature.role))
  ) {
    push(
      issues,
      'AR-AUDITOR-SIGNER-MISSING',
      'warning',
      'signatures',
      'Revisionsberättelse krävs men ingen revisor finns bland undertecknarna.',
      'Lägg till revisorn bland undertecknarna innan versionen låses. Annars måste en ny version låsas och hela styrelsen skriva under igen.',
    )
  }
  if (stage === 'filing') {
    if (report.signatures.some((signature) => !signature.signed_at)) {
      push(
        issues,
        'AR-SIGNATURES-INCOMPLETE',
        'error',
        'signatures',
        'Alla registrerade undertecknare har inte ett verifierat underskriftsdatum.',
      )
    }
    if (!report.forvaltningsberattelse.agm_date) {
      push(issues, 'AR-AGM-DATE', 'error', 'agm', 'Datum för årsstämman saknas.')
    }
    // signed_at is an instant: its day is the Swedish one, as the PDF and the
    // iXBRL print it (signatureDate), never its first ten UTC characters.
    const signedDates = report.signatures
      .map((signature) => parseIsoDate(signatureDate(signature.signed_at)))
      .filter((date): date is Date => date !== null)
    if (report.signatures.some((signature) => signature.signed_at && !parseIsoDate(signatureDate(signature.signed_at)))) {
      push(issues, 'AR-SIGNATURE-DATE-INVALID', 'error', 'signatures', 'Ett underskriftsdatum är ogiltigt.')
    }
    if (periodEnd && signedDates.some((date) => date <= periodEnd)) {
      push(
        issues,
        'AR-SIGNATURE-BEFORE-PERIOD-END',
        'error',
        'signatures',
        'Årsredovisningen har undertecknats innan räkenskapsåret avslutades.',
      )
    }
    if (today && signedDates.some((date) => date > today)) {
      push(issues, 'AR-SIGNATURE-IN-FUTURE', 'error', 'signatures', 'Ett underskriftsdatum ligger i framtiden.')
    }
    // The stämma date's own checks (agm-date-checks.ts), which the date's
    // two entry points show as well.
    for (const agmIssue of agmDateIssues({
      agmDate: report.forvaltningsberattelse.agm_date,
      periodEnd: report.fiscal_period.period_end,
      signedAt: report.signatures.map((signature) => signature.signed_at),
      today: todayIso,
    })) {
      push(issues, agmIssue.code, agmIssue.severity, 'agm', agmIssue.message, agmIssue.remediation)
    }
    if (!disclosures.agm_disposition_outcome) {
      push(
        issues,
        'AR-AGM-DISPOSITION-OUTCOME',
        'error',
        'agm',
        'Årsstämmans beslut om resultatdisposition är inte registrerat.',
      )
    }
    if (
      disclosures.agm_disposition_outcome === 'alternative_decision' &&
      !disclosures.agm_disposition_decision?.trim()
    ) {
      push(
        issues,
        'AR-AGM-ALTERNATIVE-MISSING',
        'error',
        'agm',
        'Årsstämmans alternativa beslut om resultatdisposition saknar text.',
      )
    }
    // ÅRL 6 kap. 3 § p. 1: the förvaltningsberättelse of an ekonomisk
    // förening must state material changes in the number of members.
    if (
      writesArsredovisningUnderEfl(report.company.entity_type) &&
      !report.forvaltningsberattelse.member_disclosures?.member_count_change?.trim()
    ) {
      push(
        issues,
        'AR-EF-MEMBER-INFO',
        'error',
        'management_report',
        'Förvaltningsberättelsen saknar uppgift om väsentliga förändringar i medlemsantalet (ÅRL 6 kap. 3 §).',
      )
    }
    // ÅRL 6 kap. 3 § p. 3: when the förening has förlagsinsatser, the
    // förvaltningsberättelse states the right to dividend they carry. The
    // PDF prints "uppgift saknas" for an empty text, which would be a
    // false statement next to a nonzero balance-sheet post.
    const forlagsinsatserBalance =
      report.balansrakning.equity_liabilities.find(
        (row) => row.semantic_key === 'balance_sheet_forlagsinsatser',
      )?.current ?? 0
    if (
      writesArsredovisningUnderEfl(report.company.entity_type) &&
      forlagsinsatserBalance !== 0 &&
      !report.forvaltningsberattelse.member_disclosures?.forlagsinsatser_dividend_right?.trim()
    ) {
      push(
        issues,
        'AR-EF-FORLAGSINSATSER-DIVIDEND',
        'error',
        'management_report',
        'Föreningen har förlagsinsatser men förvaltningsberättelsen saknar uppgift om den rätt till utdelning som de medför (ÅRL 6 kap. 3 §).',
      )
    }
    // ÅRL 6 kap. 3 § p. 2 and 4: the two amounts are statements of fact, so
    // an unanswered one (null) is not read as "inga". The repayable insatser
    // are always asked; the redeemable förlagsinsatser only when the förening
    // has förlagsinsatser, since without any the sum is necessarily nil.
    const memberDisclosures = report.forvaltningsberattelse.member_disclosures
    if (
      writesArsredovisningUnderEfl(report.company.entity_type) &&
      (memberDisclosures?.insatser_repayable_next_year == null ||
        (forlagsinsatserBalance !== 0 && memberDisclosures?.forlagsinsatser_redeemable_two_years == null))
    ) {
      push(
        issues,
        'AR-EF-MEMBER-AMOUNTS',
        'error',
        'management_report',
        'Förvaltningsberättelsen saknar belopp för insatser som ska återbetalas eller förlagsinsatser som ska lösas in (ÅRL 6 kap. 3 §).',
        'Ange beloppen, eller 0 om det inte finns några.',
      )
    }
    // EFL 8 kap. 1 §: an ekonomisk förening always has a revisor, so the
    // revisionsberättelse is required whatever the profile answer says.
    const auditorReportRequired =
      profile.auditor_report_required ||
      (isEntityType(report.company.entity_type) &&
        requiresAuditorRegardlessOfSize(report.company.entity_type))
    if (auditorReportRequired && !profile.auditor_report_included) {
      push(
        issues,
        'AR-AUDITOR-REPORT-MISSING',
        'error',
        'filing',
        'Revisionsberättelse krävs men är inte markerad som inkluderad i inlämningspaketet.',
      )
    }
  }

  for (const warning of report.warnings) {
    push(issues, 'AR-SOURCE-WARNING', 'warning', 'statements', warning)
  }
  for (const error of report.errors ?? []) {
    push(issues, 'AR-SOURCE-ERROR', 'error', 'notes', error)
  }

  const errorCount = issues.filter((item) => item.severity === 'error').length
  const warningCount = issues.filter((item) => item.severity === 'warning').length
  return {
    stage,
    ok: errorCount === 0,
    error_count: errorCount,
    warning_count: warningCount,
    issues,
  }
}
