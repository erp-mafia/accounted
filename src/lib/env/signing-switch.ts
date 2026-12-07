/**
 * SIGNING_ENABLED: BankID document signing (signing requests, the /signera
 * page and their API and MCP doors). Unset = off.
 *
 * It rolls out per company, like AUTOGIRO_COMPANY_IDS: `1`, `true` or `*`
 * opens it for every company, a comma-separated list of company ids for
 * those only. An enabled `signing` row in company_features
 * (lib/company-features) opens it for that company too.
 *
 * SIGNING_ARSREDOVISNING_ENABLED is the same for the board's BankID
 * signatures on a locked årsredovisning, on top of SIGNING_ENABLED: it waits
 * for Bolagsverket's answer on the signature form.
 *
 * The switch only opens the doors; signing also needs a BankID provider
 * (lib/signing/bankid-provider.ts), which is hosted-only, and the company's
 * paid capability (lib/signing/requests.ts). What the switch never stops:
 * signing a request already sent, and reading a request or its signed copy
 * and evidence package, which are the company's records once a signature
 * exists.
 */
import type { CompanyFeatureKey } from '@/lib/company-features/registry'
import { companyFeatureOn, companyFeatureRollout, envCompanyRollout } from '@/lib/company-features/rollout'

type Env = Record<string, string | undefined>

export type SigningRollout = 'all' | readonly string[]

/** Every company when the variable says so (even without a company id), else the listed company or the table's. */
function opens(key: CompanyFeatureKey, companyId: string | null | undefined, env: Env): boolean {
  if (envCompanyRollout(key, env) === 'all') return true
  return companyFeatureOn(key, companyId, env)
}

export function signingRollout(env: Env = process.env): SigningRollout {
  return companyFeatureRollout('signing', env)
}

/** Whether signing is switched on for this company. */
export function signingEnabledFor(companyId: string | null | undefined, env: Env = process.env): boolean {
  return opens('signing', companyId, env)
}

/** Whether the board's BankID signing of the årsredovisning is switched on for this company. */
export function arsredovisningSigningEnabledFor(companyId: string | null | undefined, env: Env = process.env): boolean {
  return signingEnabledFor(companyId, env) && opens('signing_arsredovisning', companyId, env)
}
