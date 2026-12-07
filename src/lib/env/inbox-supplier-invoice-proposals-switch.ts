/**
 * INBOX_SUPPLIER_INVOICE_PROPOSALS_COMPANY_IDS: for the listed companies, an
 * inbox item the reading found to be a complete supplier invoice is staged
 * as a proposal to register it (lib/operations/inbox-supplier-invoice-proposal.ts),
 * waiting in Att godkänna for a person. Unset = nobody: every item waits for
 * a person to fill in Skapa leverantörsfaktura, as before.
 *
 * It rolls out per company, like BOOKING_PRECEDENT_COMPANY_IDS: `*` opens it
 * for every company, a comma-separated list of company ids for those only.
 * An enabled `inbox_supplier_invoice_proposals` row in company_features
 * (lib/company-features) opens it for that company too, with no redeploy.
 *
 * What the switch never changes: how anything books. It only stages; the
 * approval registers the invoice through the same conversion a person's
 * form uses.
 *
 * Read on the server only.
 */
import { companyFeatureOn, companyFeatureRollout } from '@/lib/company-features/rollout'

type Env = Record<string, string | undefined>

export type InboxSupplierInvoiceProposalsRollout = 'all' | readonly string[]

/** The companies in the rollout: `'all'` for `*`, else the listed ids and the table's (lowercased, each once). */
export function inboxSupplierInvoiceProposalsRollout(env: Env = process.env): InboxSupplierInvoiceProposalsRollout {
  return companyFeatureRollout('inbox_supplier_invoice_proposals', env)
}

/** Whether the switch is on for this company. */
export function isInboxSupplierInvoiceProposalsEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  return companyFeatureOn('inbox_supplier_invoice_proposals', companyId, env)
}
