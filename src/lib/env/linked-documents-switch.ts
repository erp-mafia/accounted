/**
 * LINKED_DOCUMENTS_COMPANY_IDS: for the listed companies a mail that carries
 * no file but links to its invoice (a Stripe, Billogram or fakturan.nu link:
 * lib/intake/linked-document.ts) is filed by the invoice fetched from the
 * link, not by the mail's text (invoice-inbox fetch-linked-document.ts).
 * Unset = nobody: such a mail is filed by its text as before. `*` opens it
 * for every company, a comma-separated list for those only, and an enabled
 * `linked_documents` row in company_features opens it for that company with
 * no redeploy.
 */
import { companyFeatureOn } from '@/lib/company-features/rollout'

export function isLinkedDocumentsEnabled(
  companyId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return companyFeatureOn('linked_documents', companyId, env)
}
