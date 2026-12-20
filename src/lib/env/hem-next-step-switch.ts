/**
 * HEM_NEXT_STEP_COMPANY_IDS: for the listed companies Hem names the next step
 * of the work (lib/worklist/hem-step.ts) under its headline and makes it the
 * page's button: approve what is prepared, let the connected AI prepare the
 * bank rows, connect one, or let it run every week. Unset = nobody: Hem stays
 * as it is. `*` opens it for every company, a comma-separated list for those
 * only, and an enabled `hem_next_step` row in company_features opens it for
 * that company with no redeploy.
 */
import { companyFeatureOn } from '@/lib/company-features/rollout'

export function isHemNextStepEnabled(
  companyId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return companyFeatureOn('hem_next_step', companyId, env)
}
