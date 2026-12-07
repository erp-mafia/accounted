/**
 * Who may start a new Gmail consent.
 *
 * While Google's restricted-scope review is open, every consent on the hosted
 * app shows "Google hasn't verified this app", and prospects bounce off it
 * (observed 2026-09-05). The connect button is therefore withheld on hosted
 * unless the company is on `GOOGLE_MAIL_CONNECT_COMPANY_IDS`:
 *
 *   unset or empty   nobody can start a consent (the default while in review)
 *   `*`              everybody (set this once Google has approved the scope)
 *   `id1,id2`        only those companies (the reviewer's demo company, the
 *                    company the demo video is recorded in)
 *
 * An enabled `google_mail_connect` row in company_features
 * (lib/company-features) lets that company start a consent too.
 *
 * Existing connections are untouched: the hunt keeps searching mailboxes that
 * were connected before, and disconnecting still works. Self-hosted installs
 * run their own Google app with their own verification status, so the gate
 * does not apply there.
 */
import { companyFeatureOn } from '@/lib/company-features/rollout'
import { isSelfHosted } from '@/lib/env/public-flags'

export const MAIL_CONNECT_ALLOWLIST_ENV = 'GOOGLE_MAIL_CONNECT_COMPANY_IDS'

export function isMailConnectEnabled(
  companyId: string,
  raw: string | undefined = process.env[MAIL_CONNECT_ALLOWLIST_ENV],
): boolean {
  if (isSelfHosted()) return true
  // A `*` anywhere in the list opens it for everybody, as it always has.
  if (raw?.split(',').some((id) => id.trim() === '*')) return true
  return companyFeatureOn('google_mail_connect', companyId, { [MAIL_CONNECT_ALLOWLIST_ENV]: raw })
}
