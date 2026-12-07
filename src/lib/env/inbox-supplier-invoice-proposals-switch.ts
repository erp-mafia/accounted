/**
 * INBOX_SUPPLIER_INVOICE_PROPOSALS_COMPANY_IDS: for the listed companies, an
 * inbox item the reading found to be a complete supplier invoice is staged
 * as a proposal to register it (lib/operations/inbox-supplier-invoice-proposal.ts),
 * waiting in Att godkänna for a person. Unset = nobody: every item waits for
 * a person to fill in Skapa leverantörsfaktura, as before.
 *
 * It rolls out per company, like BOOKING_PRECEDENT_COMPANY_IDS: `*` opens it
 * for every company, a comma-separated list of company ids for those only.
 *
 * What the switch never changes: how anything books. It only stages; the
 * approval registers the invoice through the same conversion a person's
 * form uses.
 *
 * Read on the server only.
 */
type Env = Record<string, string | undefined>

export type InboxSupplierInvoiceProposalsRollout = 'all' | readonly string[]

/** The companies in the rollout: `'all'` for `*`, else the listed ids (lowercased, each once). */
export function inboxSupplierInvoiceProposalsRollout(env: Env = process.env): InboxSupplierInvoiceProposalsRollout {
  const raw = env.INBOX_SUPPLIER_INVOICE_PROPOSALS_COMPANY_IDS?.trim()
  if (!raw) return []
  if (raw === '*') return 'all'
  return [...new Set(raw.toLowerCase().split(',').map((s) => s.trim()).filter(Boolean))]
}

/** Whether the switch is on for this company. */
export function isInboxSupplierInvoiceProposalsEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  if (!companyId) return false
  const rollout = inboxSupplierInvoiceProposalsRollout(env)
  return rollout === 'all' || rollout.includes(companyId.toLowerCase())
}
