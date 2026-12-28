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
import { levenshteinDistance } from '@/lib/documents/core-receipt-matcher'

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

/** A name ends in a company form when it is a company's: "Linnégatan Design AB", "Acme Ltd". */
const ENDS_IN_COMPANY_FORM = /(?:^|\s)(?:ab|aktiebolag|hb|kb|handelsbolag|ltd|limited|inc|llc|gmbh|oy|aps|bv|plc|corp|corporation)$/

/** A name key with its accents taken off: "löttorp" and "lottorp" are one name read twice. */
const withoutAccents = (key: string): string => key.normalize('NFD').replace(/\p{M}/gu, '')

/**
 * The reading's buyer is named as another company, with no number to say
 * which: a name ending in a company form (AB, Aktiebolag, HB, Ltd, GmbH) that
 * differs from the company's own in more than the honest ways a name is
 * misread or shortened. It shares no word of three letters or more with the
 * company's name, is not the same name with its spaces moved ("Grey deco",
 * "Greydeco") and is more than two letters from it (a misread "Prosoure").
 * A person's name, an account label ("x's Organization") or a name sharing a
 * word with the company's never counts, nor does any name while the
 * company's own has no key (companyNameKey).
 */
export function buyerNamedAsAnotherCompany(
  buyer: { name?: string | null; orgNumber?: string | null; vatNumber?: string | null } | null | undefined,
  identity: CompanyIdentity,
): boolean {
  if (!buyer || buyer.orgNumber?.trim() || buyer.vatNumber?.trim()) return false
  // The name's first line: a reading may carry the address under it.
  const name = (buyer.name ?? '').split('\n')[0]
  if (!ENDS_IN_COMPANY_FORM.test(normaliseSupplierName(name) ?? '')) return false
  const ownKey = companyNameKey(identity.name)
  const theirKey = companyNameKey(name)
  if (!ownKey || !theirKey) return false
  const own = withoutAccents(ownKey)
  const theirs = withoutAccents(theirKey)
  if (own.includes(theirs) || theirs.includes(own)) return false
  const ownWords = new Set(own.split(' ').filter((word) => word.length >= 3))
  if (theirs.split(' ').some((word) => ownWords.has(word))) return false
  return levenshteinDistance(own.replace(/ /g, ''), theirs.replace(/ /g, '')) > 2
}

/** A company as the buyer's numbers are compared with it. */
export interface NumberedCompany {
  id: string
  name: string | null
  org_number: string | null
}

/**
 * The one company among `companies` the buyer's organisationsnummer or Swedish
 * VAT number is, or null when the numbers name none of them, or more than one.
 * A name is never enough here: a number is the law's own answer to whom a
 * document is addressed.
 */
export function companyNamedByNumber<Company extends NumberedCompany>(
  buyer: { orgNumber?: string | null; vatNumber?: string | null } | null | undefined,
  companies: readonly Company[],
): Company | null {
  if (!buyer) return null
  const buyerVat = (buyer.vatNumber ?? '').replace(/[\s.-]/g, '').toUpperCase()
  const named = companies.filter((company) => {
    if (!company.org_number) return false
    if (buyer.orgNumber && sameOrgNumber(buyer.orgNumber, company.org_number)) return true
    const vat = deriveSwedishVatNumber(company.org_number)
    return !!vat && buyerVat === vat
  })
  return named.length === 1 ? named[0] : null
}

/** The first evidence that the document is the company's, or null for none. */
export function companyEvidenceOf(reading: unknown, facts: CompanyEvidenceFacts): CompanyEvidence | null {
  const data = reading as { buyer?: { name?: string | null; orgNumber?: string | null; vatNumber?: string | null } | null } | null
  if (addressedToCompany(data?.buyer, facts.identity)) return 'buyer'
  if (facts.cardKnown) return 'card'
  if (facts.supplierKnown) return 'supplier'
  return null
}
