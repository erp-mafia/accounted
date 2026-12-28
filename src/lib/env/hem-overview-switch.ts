/**
 * HEM_OVERVIEW_COMPANY_IDS: for the listed companies Hem is an overview: what
 * is urgent, one row to the Inkorg, and blocks the person chooses and orders
 * (lib/hem/blocks.ts), with links to the pages their own AI built
 * (lib/hem/pages.ts). Unset = nobody: Hem stays the to-do list it is.
 *
 * The Inkorg then holds the list Hem gives up, so the switch changes nothing
 * on its own: the decision inbox has to be on for the company too
 * (isDecisionInboxEnabled). `*` opens it for every such company, a
 * comma-separated list for those only, and an enabled `hem_overview` row in
 * company_features opens it for that company with no redeploy.
 */
import { companyFeatureOn } from '@/lib/company-features/rollout'
import { isDecisionInboxEnabled } from './att-gora-list-switch'

export function isHemOverviewEnabled(
  companyId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return companyFeatureOn('hem_overview', companyId, env) && isDecisionInboxEnabled(companyId, env)
}
