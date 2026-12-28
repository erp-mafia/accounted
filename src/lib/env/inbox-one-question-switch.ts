/**
 * INBOX_ONE_QUESTION_COMPANY_IDS: for the listed companies each arriving
 * inbox document is decided by one model question (lib/operations/
 * inbox-question.ts: whose it is, and whether the company has it already)
 * instead of the four checks it replaces (no document, copy, private, whose).
 * Unset = nobody: the four checks run as before. `*` opens it for every
 * company, a comma-separated list for those only, and an enabled
 * `inbox_one_question` row in company_features opens it for that company with
 * no redeploy.
 *
 * Its answers move items out of the Inkorg, as the inflow sorter's do, so it
 * is on only where the sorter is.
 */
import { companyFeatureOn } from '@/lib/company-features/rollout'
import { isInflowSorterEnabled } from './inflow-sorter-switch'

export function isInboxOneQuestionEnabled(
  companyId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return companyFeatureOn('inbox_one_question', companyId, env) && isInflowSorterEnabled(companyId, env)
}
