/**
 * Arkiv has two layers with two gates.
 *
 * The shelf is on for every company: upload, read the pages, a cheap type,
 * the list, search, and the pages served to an agent. It costs no model call
 * beyond reading (text layers are free; photos go through the vision model
 * under the daily page budget), it writes nothing into the company, and it
 * is version one: documents stored almost raw, an agent able to read them.
 *
 * The brain rolls out per company: extraction, facts, agreements with their
 * obligations, findings, questions, the graph. ARKIV_BRAIN_COMPANY_IDS lists
 * the companies (comma-separated ids, or `*` for everyone); unset means
 * nobody, so a deploy never starts extracting every archive at once.
 *
 * The section in the app (the Dokument entry in the sidebar and its pages)
 * shows only for the companies in ARKIV_COMPANY_IDS (ids, or `*`) while it
 * is being finished; unset means nobody sees it. The shelf keeps working
 * underneath for everyone: the pipeline reads and types, the MCP tools serve
 * the pages, and the rows in Att göra that point into the section stay
 * hidden with it. Nothing leaves Underlag for the section while it is hidden
 * (invoice-inbox route-from-arkiv).
 *
 * An enabled row in company_features (keys `arkiv_brain` and `arkiv`,
 * lib/company-features) opens either for that company too.
 */
import { companyFeatureOn, companyFeatureRollout } from '@/lib/company-features/rollout'

export function arkivBrainRollout(): 'all' | string[] {
  // Each company once: the crons walk this list, and a repeated id would take a slot per repeat.
  return companyFeatureRollout('arkiv_brain')
}

/** The brain: only for the companies in ARKIV_BRAIN_COMPANY_IDS (or company_features). */
export function isArkivBrainEnabled(companyId: string | null | undefined): boolean {
  return companyFeatureOn('arkiv_brain', companyId)
}

/** The companies that see the Dokument section in the app: ARKIV_COMPANY_IDS, ids or `*`, unset = nobody (or company_features). */
export function arkivSectionRollout(): 'all' | string[] {
  return companyFeatureRollout('arkiv')
}

/** The section in the app: the sidebar entry, /arkiv and its pages, and the Att göra rows that lead there. */
export function isArkivSectionEnabled(companyId: string | null | undefined): boolean {
  return companyFeatureOn('arkiv', companyId)
}
