/**
 * ANNUAL_REPORT_FLOW_COMPANY_IDS: the årsredovisning as nine steps, one at a
 * time (Företaget, Resultaträkning, Balansräkning, Skatt, Resultatdisposition,
 * Noter, Förvaltningsberättelse, Underskrifter, Lämna in), instead of the one
 * long page.
 *
 * It rolls out per company, like BOLAGET_COMPANY_IDS: `*` opens it for every
 * company, a comma-separated list of company ids for those only, and an
 * enabled company_features row under annual_report_flow adds a company.
 * Unset, the variable adds nobody, but a company with an enabled row keeps
 * the nine steps: to give it the one page back, disable its row.
 *
 * What the switch never changes: the document. Both pages read and write the
 * same routes, so the figures, the checks, the versions, the signatures and
 * the filing are the same whichever page a company sees.
 */
import { companyFeatureOn, companyFeatureRollout } from '@/lib/company-features/rollout'

type Env = Record<string, string | undefined>

export type AnnualReportFlowRollout = 'all' | readonly string[]

/** The companies in the rollout: `'all'` for `*`, else the listed ids (lowercased, each once). */
export function annualReportFlowRollout(env: Env = process.env): AnnualReportFlowRollout {
  return companyFeatureRollout('annual_report_flow', env)
}

/** Whether the nine-step årsredovisning is switched on for this company. */
export function isAnnualReportFlowEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  return companyFeatureOn('annual_report_flow', companyId, env)
}
