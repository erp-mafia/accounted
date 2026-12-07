/**
 * COMPANY_QUESTIONS_COMPANY_IDS: the question list (company_questions), its
 * page and routes in the app, its MCP doors and its briefing part. Unset =
 * nobody.
 *
 * It rolls out per company, like BOLAGET_COMPANY_IDS: `*` opens it for every
 * company, a comma-separated list of company ids for those only.
 *
 * What the switch never stops: the rows already written. Switching it off
 * hides the list, it does not delete or change a question.
 */
import { companyFeatureOn, companyFeatureRollout } from '@/lib/company-features/rollout'

type Env = Record<string, string | undefined>

export type CompanyQuestionsRollout = 'all' | readonly string[]

/** The companies in the rollout: `'all'` for `*`, else the listed ids and the ones company_features switched on (lowercased, each once). */
export function companyQuestionsRollout(env: Env = process.env): CompanyQuestionsRollout {
  return companyFeatureRollout('company_questions', env)
}

/** Whether the question list is switched on for this company. */
export function isCompanyQuestionsEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  return companyFeatureOn('company_questions', companyId, env)
}
