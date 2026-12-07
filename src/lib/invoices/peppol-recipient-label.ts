import { normalizeOrgNumber } from '@/lib/invariants/org-number'

/**
 * The recipient an e-invoice to the customer is addressed to, written
 * scheme:identifier for the person who confirms the send (the Peppol send
 * confirms on the invoice page and in the editor).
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
export function buyerPeppolRecipientLabel(
  customer: { peppol_id?: string | null; org_number?: string | null } | null | undefined,
): string {
  const ownId = customer?.peppol_id?.trim()
  if (ownId) return ownId
  const orgNumber = normalizeOrgNumber(customer?.org_number) ?? customer?.org_number?.trim() ?? ''
  return orgNumber ? `0007:${orgNumber}` : '0007'
}
