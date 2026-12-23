/**
 * Whether a document read out of a person's own mailbox is the company's.
 *
 * A company may connect the owner's personal mailbox (a gmail.com address, an
 * outlook.com address): it holds the company's receipts, and the owner's
 * private ones beside them, the commute ticket and the gym. Only the company's
 * belong in its Inkorg. A mailbox at the company's own domain is the
 * company's, and nothing here asks about it.
 *
 * The evidence that a document is the company's, any one of:
 *   buyer     it is addressed to the company: its organisationsnummer or VAT
 *             number, or the company's name, as the buyer;
 *   card      it was paid with a card the company knows as its own;
 *   supplier  the company books this supplier already: the item matched a
 *             supplier card, or an item from the same supplier is booked.
 * Without any of them, whether it is a cost of the company's business is a
 * judgement on what was bought (lib/operations/inbox-private.ts asks the
 * model, and leaves the item when the model is not sure).
 *
 * Pure: no client, no I/O.
 */
import { sameOrgNumber } from '@/lib/invariants/org-number'
import { deriveSwedishVatNumber } from '@/lib/vat/vat-number'
import { normaliseSupplierName } from '@/lib/documents/same-invoice-reading'

/**
 * The mail services whose addresses are people's own, not a company's: a
 * mailbox at one of these domains is a personal mailbox. Matched on the whole
 * domain, a country's own (hotmail.se, yahoo.se) included.
 */
const PERSONAL_MAIL_DOMAIN =
  /^(?:gmail\.com|googlemail\.com|(?:hotmail|outlook|live|msn|yahoo|ymail|gmx|aol)\.[a-z.]{2,6}|icloud\.com|me\.com|mac\.com|proton\.me|protonmail\.(?:com|ch)|pm\.me|telia\.com|spray\.se|bredband\.net|comhem\.se|bahnhof\.se)$/

/** True when the address is a person's own mailbox at a public mail service. */
export function isPersonalMailbox(address: string | null | undefined): boolean {
  if (typeof address !== 'string') return false
  const at = address.trim().toLowerCase().lastIndexOf('@')
  if (at < 1) return false
  return PERSONAL_MAIL_DOMAIN.test(address.trim().toLowerCase().slice(at + 1))
}

/** What the company is known by, for the buyer check. */
export interface CompanyIdentity {
  name: string | null
  orgNumber: string | null
}

/** What the caller looked up about the document. */
export interface CompanyEvidenceFacts {
  identity: CompanyIdentity
  /** The card the reading names is one of the company's own cards. */
  cardKnown: boolean
  /** The company books this supplier already (a supplier card it matched, or a booked item from it). */
  supplierKnown: boolean
}

export type CompanyEvidence = 'buyer' | 'card' | 'supplier'

/** A name as compared: case, punctuation and the company form (AB, Aktiebolag, HB, Ltd, Inc) do not count. */
function companyNameKey(name: string | null | undefined): string | null {
  const key = normaliseSupplierName(name)
  if (!key) return null
  const bare = key.replace(/\b(?:ab|aktiebolag|aktiebolaget|hb|kb|ef|ltd|limited|inc|llc|gmbh|oy|as|a s)\b/g, ' ').replace(/\s+/g, ' ').trim()
  return bare.length >= 3 ? bare : null
}

/** The reading's buyer is the company: one of its numbers, or its name. */
export function addressedToCompany(
  buyer: { name?: string | null; orgNumber?: string | null; vatNumber?: string | null } | null | undefined,
  identity: CompanyIdentity,
): boolean {
  if (!buyer) return false
  if (identity.orgNumber) {
    if (buyer.orgNumber && sameOrgNumber(buyer.orgNumber, identity.orgNumber)) return true
    const ownVat = deriveSwedishVatNumber(identity.orgNumber)
    const buyerVat = (buyer.vatNumber ?? '').replace(/[\s.-]/g, '').toUpperCase()
    if (ownVat && buyerVat === ownVat) return true
  }
  const own = companyNameKey(identity.name)
  const theirs = companyNameKey(buyer.name)
  return !!own && !!theirs && (own === theirs || theirs.includes(own))
}

/** The first evidence that the document is the company's, or null for none. */
export function companyEvidenceOf(reading: unknown, facts: CompanyEvidenceFacts): CompanyEvidence | null {
  const data = reading as { buyer?: { name?: string | null; orgNumber?: string | null; vatNumber?: string | null } | null } | null
  if (addressedToCompany(data?.buyer, facts.identity)) return 'buyer'
  if (facts.cardKnown) return 'card'
  if (facts.supplierKnown) return 'supplier'
  return null
}
