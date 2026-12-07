/**
 * BOLAGET_COMPANY_IDS: the Bolaget surfaces, here the year-end stock count
 * (inventeringslista, LIV 1955:257): its page under bokslut, its routes and
 * its MCP tools. Comma-separated company ids, or `*` for every company;
 * unset means nobody, so the feature ships dark.
 *
 * The same variable gates every Bolaget wave; this file reads it for the
 * stock count only. An enabled `bolaget` row in company_features
 * (lib/company-features) opens it for that company too.
 */
import { companyFeatureConfigured, companyFeatureOn, companyFeatureRollout } from '@/lib/company-features/rollout'

type Env = Record<string, string | undefined>

export type StockCountRollout = 'all' | readonly string[]

export function stockCountRollout(env: Env = process.env): StockCountRollout {
  return companyFeatureRollout('bolaget', env)
}

/** Whether any company has the stock count: the MCP tools are listed only then. */
export function stockCountConfigured(env: Env = process.env): boolean {
  return companyFeatureConfigured('bolaget', env)
}

/** Whether the stock count is switched on for this company. */
export function stockCountEnabledFor(companyId: string | null | undefined, env: Env = process.env): boolean {
  return companyFeatureOn('bolaget', companyId, env)
}
