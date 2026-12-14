import { skatteverketConnectorMode } from '@/lib/connect/instance/upstreams'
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

/** The configured base URL without a trailing slash, or null when the API is off. */
export function incomeTaxApiBaseUrl(): string | null {
  const raw = process.env.SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL?.trim()
  if (!raw) return null
  return raw.replace(/\/+$/, '')
}

/**
 * Whether the company may send its income tax return through the API here:
 * the Skatteverket integration is on, the API's base URL is set, and the
 * company's Skatteverket calls do not go through the connector.
 */
export function incomeTaxApiAvailable(companyId: string): boolean {
  return isSkatteverketEnabled() && incomeTaxApiBaseUrl() !== null && skatteverketConnectorMode(companyId) === null
}
