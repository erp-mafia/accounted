import { companyFeatureOn } from '@/lib/company-features/rollout'
import { skatteverketConnectorMode } from '@/lib/connect/instance/upstreams'
import { isSelfHosted } from '@/lib/env/public-flags'
import { isSkatteverketEnabled } from './enabled'

/**
 * Whether, and where, this installation sends an INK2 or INK3 to Skatteverket
 * through the Inkomstdeklaration 2-4 API, and the identity of that API.
 *
 * The API is off until SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL names its
 * base URL, and it has no default: unlike moms, AGI and skattekonto, an unset
 * variable hides the whole path (the send step on the INK2 page, the routes,
 * the status reads), and the SRU file for Filöverföring stays the only way
 * the return leaves Accounted. Skatteverket's base URLs for its test and
 * production services are in Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04
 * avsnitt 5.1 and in docs/SELF-HOSTING.md.
 *
 * On the hosted app it then opens per company: the base URL alone opens it for
 * nobody, and the company_features key income_tax_filing
 * (INCOME_TAX_FILING_COMPANY_IDS, `*` for every company) names the companies
 * that have it. A self-hosted installation serves its own companies, so there
 * the base URL is the whole switch.
 *
 * Connector mode (a self-host on the connector key, or a hosted company in
 * CONNECT_SKV_CANARY_COMPANIES) is left out: the broker's service allowlist
 * does not carry this API, and a call through it would be refused there.
 *
 * Server-side env only (no NEXT_PUBLIC_ prefix), so a flip on Vercel takes
 * effect without a rebuild, as SKATTEVERKET_ENABLED does.
 */
export const INCOME_TAX_API_BASE_URL_ENV = 'SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL'

/**
 * The scope a token must carry for the API: "I det här API:et används följande
 * security scope: inkforetag" (Utvecklarportalen, Inkomstdeklaration 2-4,
 * Komplett testtjänst steg 2). It is already in the scope string every BankID
 * consent asks for (lib/connect/upstreams/skatteverket-oauth.ts).
 */
export const INCOME_TAX_SCOPE = 'inkforetag'

/** The test service's host (Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04 avsnitt 5.1). */
const TEST_HOST = 'api.test.skatteverket.se'

/**
 * Which of Skatteverket's services the configured base URL names. An upload
 * is recorded under it, and the page and the status check read only the
 * uploads of the service they ask: an underlag in the test service is in no
 * company's real eget utrymme. The API's own base URL decides, not the moms
 * API's. A base URL that is no URL reads as production: the transport refuses
 * it (requireHttpsUrl) before anything is sent.
 */
export function incomeTaxApiEnvironment(): 'test' | 'production' {
  const url = incomeTaxApiBaseUrl()
  return url !== null && URL.canParse(url) && new URL(url).host === TEST_HOST ? 'test' : 'production'
}

/** The configured base URL without a trailing slash, or null when the API is off. */
export function incomeTaxApiBaseUrl(): string | null {
  const raw = process.env.SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL?.trim()
  if (!raw) return null
  return raw.replace(/\/+$/, '')
}

/**
 * Whether the company may send its income tax return through the API here:
 * the Skatteverket integration is on, the API's base URL is set, the company
 * is switched on for it (every company on a self-hosted installation), and
 * its Skatteverket calls do not go through the connector.
 */
export function incomeTaxApiAvailable(companyId: string): boolean {
  return (
    isSkatteverketEnabled() &&
    incomeTaxApiBaseUrl() !== null &&
    (isSelfHosted() || companyFeatureOn('income_tax_filing', companyId)) &&
    skatteverketConnectorMode(companyId) === null
  )
}
