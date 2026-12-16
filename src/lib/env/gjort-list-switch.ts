/**
 * ATT_GORA_LIST_COMPANY_IDS, read for Gjort: for the listed companies Gjort
 * (/?vy=gjort) lists everything that was handled, newest first and a day at
 * a time: the underlag that became something (booked on a verifikat,
 * registered as a supplier invoice, saved in Dokument, removed from the
 * Inkorg, or a copy of a file already in), the verifikat booked without a
 * person, and the proposals decided in Att godkänna (lib/worklist/gjort.ts).
 * Unset = nobody: Gjort stays the list of decided proposals.
 *
 * The same variable as the one list of Att göra (Att bokföra grouped by the
 * next step), so one flip turns on both halves: what needs the person and
 * what was done. It rolls out per company: `*` opens it for every company, a
 * comma-separated list of company ids for those only.
 *
 * The variable alone decides here, parsed by the one parse of an allow-list
 * (parseCompanyAllowlist), until `att_gora_list` is a key in COMPANY_FEATURES
 * (its CHECK change comes with the one list); then this asks companyFeatureOn
 * like every other switch.
 *
 * What the switch never changes: anything that is read. Gjort writes nothing.
 */
import { parseCompanyAllowlist } from '@/lib/company-features/rollout'

type Env = Record<string, string | undefined>

/** Whether Gjort lists everything that was handled for this company. */
export function isGjortListEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  if (!companyId) return false
  const rollout = parseCompanyAllowlist(env.ATT_GORA_LIST_COMPANY_IDS)
  return rollout === 'all' || rollout.includes(companyId.toLowerCase())
}
