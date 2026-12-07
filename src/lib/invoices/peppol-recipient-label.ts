import { normalizeOrgNumber } from '@/lib/invariants/org-number'

type RecipientCustomer = { peppol_id?: string | null; org_number?: string | null } | null | undefined

/** The recipient an e-invoice to the customer is addressed to, as a person reads it. */
export interface BuyerPeppolRecipient {
  /** scheme:identifier, e.g. 0088:7300010000001 or 0007:5566778899. */
  label: string
  /** The card's own Peppol id (customers.peppol_id); false: scheme 0007 and the organisationsnummer. */
  ownId: boolean
}

/**
 * The recipient an e-invoice to the customer is addressed to, for the person
 * who confirms the send (the Peppol send confirms on the invoice page and in
 * the editor) and for the send's answer when Peppol does not know it.
 *
 * The rule is buyerPeppolParticipant's (./peppol-identifiers.ts): the card's
 * own Peppol id when it holds one, else scheme 0007 and the buyer's
 * organisationsnummer. The card holds its id as parseCustomerPeppolId wrote
 * it (customers_peppol_id_check keeps that shape), so it is named as stored;
 * one the send cannot read is refused there, and is never shown as the org
 * number. With neither an id nor an org number, the scheme alone.
 *
 * Apart from peppol-identifiers.ts so a page that only names the recipient
 * does not load the Connect contract's schemas the parser checks with.
 */
export function buyerPeppolRecipient(customer: RecipientCustomer): BuyerPeppolRecipient {
  const ownId = customer?.peppol_id?.trim()
  if (ownId) return { label: ownId, ownId: true }
  const orgNumber = normalizeOrgNumber(customer?.org_number) ?? customer?.org_number?.trim() ?? ''
  return { label: orgNumber ? `0007:${orgNumber}` : '0007', ownId: false }
}

/** buyerPeppolRecipient's scheme:identifier alone, as the send confirms name it. */
export function buyerPeppolRecipientLabel(customer: RecipientCustomer): string {
  return buyerPeppolRecipient(customer).label
}
