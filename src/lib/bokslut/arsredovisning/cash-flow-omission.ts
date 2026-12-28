import type {
  AnnualReportComplianceIssue,
  AnnualReportEligibilityResult,
  AnnualReportFramework,
  AnnualReportSizeMetrics,
} from './compliance-types'
import type { CashFlowOmissionRule, CashFlowOmissionState } from './types'

export type { CashFlowOmissionRule, CashFlowOmissionState }

/**
 * When a K3 årsredovisning may leave out the kassaflödesanalys.
 *
 * Law (verified via .claude/skills/swedish-financial-reporting,
 * references/arsredovisning-structure.md section 7, and SKILL.md "Större
 * företag"; swedish-year-end-closing references/legal-framework.md):
 *   - ÅRL 2 kap. 1 § andra stycket: a större företag always includes a
 *     kassaflödesanalys in its årsredovisning.
 *   - BFNAR 2012:1 (K3) kap. 7: mandatory for större företag, voluntary for
 *     mindre företag.
 *   - ÅRL 1 kap. 3 § första stycket 4: större företag is a company whose
 *     securities are admitted to trading on a regulated market, or one that
 *     exceeded more than one of >50 average employees, >40 MSEK
 *     balansomslutning, >80 MSEK nettoomsättning in EACH of the two most
 *     recent fiscal years.
 *
 *   - ÅRL 2 kap. 1 § andra stycket also requires one of every
 *     bostadsrättsförening whatever its size (K3 kapitel 38): the form's
 *     profile says so (`filings.cashFlowStatement` 'always').
 *
 * The product determines the size classification itself (eligibility.ts),
 * but only from figures it holds. When either year's figures are missing or
 * the listed-securities question is unanswered, the omission needs the
 * user's explicit confirmation that the company is not a större företag; a
 * determined större företag can never omit the statement.
 */
export function cashFlowOmissionRule(input: {
  framework: AnnualReportFramework
  sizeClassification: AnnualReportEligibilityResult['size_classification']
  metrics: AnnualReportSizeMetrics
  securitiesTradedOnRegulatedMarket: boolean | null
  /** The form's requirement (cashFlowStatementRequirement): 'always' allows no omission. */
  formRequirement?: 'always' | 'larger' | null
}): CashFlowOmissionRule {
  // K2 never carries a kassaflödesanalys in this product; nothing to omit.
  if (input.framework !== 'k3') return 'forbidden'
  if (input.formRequirement === 'always') return 'forbidden'
  if (input.securitiesTradedOnRegulatedMarket === true) return 'forbidden'
  if (input.sizeClassification === 'larger') return 'forbidden'
  // eligibility.ts classifies a missing jämförelseår as 'smaller'. That is
  // right for a company's first year but not for a company whose earlier
  // years were kept in another system, which the product cannot tell apart,
  // so a missing previous year needs the user's word.
  if (
    input.sizeClassification === 'smaller' &&
    input.metrics.previous !== null &&
    input.securitiesTradedOnRegulatedMarket === false
  ) {
    return 'allowed'
  }
  return 'requires_confirmation'
}

export function resolveCashFlowOmission(input: {
  rule: CashFlowOmissionRule
  requested: boolean
  confirmed: boolean
  /** The form always carries the statement (a bostadsrättsförening). */
  requiredByForm?: boolean
}): CashFlowOmissionState {
  const omitted =
    input.requested &&
    (input.rule === 'allowed' ||
      (input.rule === 'requires_confirmation' && input.confirmed))
  return {
    rule: input.rule,
    requested: input.requested,
    confirmed: input.confirmed,
    omitted,
    ...(input.requiredByForm ? { required_by_form: true } : {}),
  }
}

/**
 * How a choice that is not honoured is withdrawn, by the controls each view
 * has: in the nine steps the Kassaflödesanalys section of Balansräkning
 * (CashFlowSection), in the one-page view the checkbox it still shows for a
 * saved choice, saved with the texts.
 */
const WITHDRAW_OMISSION =
  'Välj "Ta bort valet" under Kassaflödesanalys i steget Balansräkning. I vyn med allt på en sida: avmarkera "Utelämna kassaflödesanalysen" och klicka på "Spara texten".'

/**
 * How the size is confirmed, by the controls each view has: in the nine
 * steps the confirm question under Kassaflödesanalys in Balansräkning,
 * which saves on its own (CashFlowSection), in the one-page view the
 * checkbox it shows once the choice is made, saved with the texts.
 */
const CONFIRM_SIZE =
  'Om bolaget inte är ett större företag: svara Ja på "Bekräftar du att bolaget inte är ett större företag enligt ÅRL 1 kap. 3 §?" under Kassaflödesanalys i steget Balansräkning; svaret sparas direkt. I vyn med allt på en sida: kryssa i "Jag bekräftar att bolaget inte är ett större företag enligt ÅRL 1 kap. 3 §." och klicka på "Spara texten".'

/**
 * Completeness issues for the omission choice. A request the law or the
 * missing confirmation does not allow is not honoured (the statement stays
 * in the document), and the user is told why.
 */
export function cashFlowOmissionIssues(
  state: CashFlowOmissionState | undefined,
): AnnualReportComplianceIssue[] {
  if (!state || !state.requested || state.omitted) return []
  if (state.rule === 'forbidden' && state.required_by_form) {
    return [
      {
        code: 'AR-K3-CASHFLOW-REQUIRED',
        severity: 'warning',
        section: 'statements',
        message:
          'En bostadsrättsförening ska alltid ha en kassaflödesanalys i årsredovisningen (ÅRL 2 kap. 1 §). Valet att utelämna den tillämpas inte.',
        remediation: WITHDRAW_OMISSION,
      },
    ]
  }
  if (state.rule === 'forbidden') {
    return [
      {
        code: 'AR-K3-CASHFLOW-REQUIRED',
        severity: 'warning',
        section: 'statements',
        message:
          'Bolaget är ett större företag enligt ÅRL 1 kap. 3 §, så kassaflödesanalysen måste ingå (ÅRL 2 kap. 1 §). Valet att utelämna den tillämpas inte.',
        remediation: WITHDRAW_OMISSION,
      },
    ]
  }
  return [
    {
      code: 'AR-K3-CASHFLOW-CONFIRMATION-MISSING',
      severity: 'warning',
      section: 'statements',
      message:
        'Kassaflödesanalysen ingår fortfarande: storleken enligt ÅRL 1 kap. 3 § kan inte avgöras från bokföringen och är inte bekräftad.',
      remediation: CONFIRM_SIZE,
    },
  ]
}
