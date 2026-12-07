import { peppolParticipantSchema, type PeppolParticipant } from '@accounted/connect-contract'
import { isEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { isLegalPersonOrgNumber, normalizeOrgNumber, orgNumberKey } from '@/lib/invariants/org-number'

/**
 * One definition of what a Peppol participant identifier looks like once the
 * transport noise is stripped, shared by the document reader (EndpointID as
 * the sender wrote it), the recipient resolver (what our registrations hold)
 * and any comparison between the two. Mirrors the hosted connector's rules
 * (the Connect service) so both sides route the same document to the same
 * registration.
 *
 * - 0007 (Swedish organisation number): digits only; the twelve-digit form
 *   some senders use (16 + orgnr) is reduced to the ten-digit number.
 * - every other scheme: whitespace removed, nothing else assumed about the
 *   alphabet (0088 GLN is digits, 0192 NO:ORGNR is digits, 9915 AT:GOV is
 *   alphanumeric).
 */
export function normalizePeppolIdentifier(scheme: string, identifier: string): string {
  if (scheme.trim() === '0007') {
    const digits = identifier.replace(/\D/g, '')
    return digits.length === 12 && digits.startsWith('16') ? digits.slice(2) : digits
  }
  return identifier.replace(/\s/g, '')
}

/**
 * A Peppol participant scheme is a four-digit ICD code (0007, 0088, 0192).
 * The rule is the contract's, so the archive's CHECK, the hosted proxy and
 * the document reader agree on what a scheme is.
 */
export function isPeppolScheme(scheme: string): boolean {
  return peppolParticipantSchema.shape.scheme.safeParse(scheme.trim()).success
}

/**
 * The schemes a customer's own Peppol ID may name: the ISO 6523 ICD codes of
 * the Peppol EAS code list that the swedish-e-invoicing skill lists
 * (references/peppol-network.md, "Identifier schemes"). 0007 is the Swedish
 * organisationsnummer, 0088 the GS1 GLN that many public-sector buyers
 * receive on, one per unit.
 */
export const CUSTOMER_PEPPOL_SCHEMES = [
  '0007', '0088', '0192', '0184', '0037', '0208', '0204', '9930', '0009', '0211', '0213', '0096',
] as const

/** Why a customer's Peppol ID was refused. */
export type CustomerPeppolIdIssue = 'format' | 'scheme' | 'org_number' | 'personal_number' | 'gln'

/** What each refusal says, in both languages: the form, the API and the e-invoice preflight read these. */
export const CUSTOMER_PEPPOL_ID_MESSAGES: Record<CustomerPeppolIdIssue, { sv: string; en: string }> = {
  format: {
    sv: 'Skriv Peppol-id som schema:id, t.ex. 0088:7300010000001.',
    en: 'Write the Peppol id as scheme:id, e.g. 0088:7300010000001.',
  },
  scheme: {
    sv: 'Schemat känns inte igen. Använd t.ex. 0088 för GLN eller 0007 för organisationsnummer.',
    en: 'The scheme is not recognised. Use e.g. 0088 for a GLN or 0007 for an organisation number.',
  },
  org_number: {
    sv: 'Efter 0007 ska ett giltigt organisationsnummer stå.',
    en: 'After 0007 comes a valid Swedish organisation number.',
  },
  personal_number: {
    sv: 'Ett personnummer kan inte vara Peppol-id. Använd kundens GLN (0088).',
    en: "A personal identity number cannot be a Peppol id. Use the customer's GLN (0088).",
  },
  gln: {
    sv: 'Ett GLN (0088) har 13 siffror, där den sista är en kontrollsiffra. Kontrollera numret.',
    en: 'A GLN (0088) has 13 digits, the last a check digit. Check the number.',
  },
}

export type CustomerPeppolIdResult =
  | { ok: true; peppolId: string; participant: PeppolParticipant }
  | { ok: false; issue: CustomerPeppolIdIssue }

/**
 * A customer's own Peppol ID (customers.peppol_id), written `scheme:identifier`
 * (0088:7300010000001). Every writer and the e-invoice read it through this
 * parser, and `peppolId` is the form that is stored:
 *
 * - the scheme is one of CUSTOMER_PEPPOL_SCHEMES;
 * - 0007: a valid organisationsnummer (Luhn, Sweden CIUS SE-R-013) of a legal
 *   person, stored as its ten digits. A personnummer is refused, as on the
 *   0007 endpoint derived from the org number: a sole trader receives on a
 *   GLN, which DIGG recommends for that reason;
 * - 0088: a GLN, 13 digits whose last is the GS1 check digit (isValidGln,
 *   the rule the company's own GLN follows): a mistyped GLN is refused where
 *   it is typed, not answered at the send as a buyer missing from Peppol;
 * - any other scheme: whitespace removed, within the contract's 64 characters.
 */
export function parseCustomerPeppolId(value: string): CustomerPeppolIdResult {
  const text = value.trim()
  const colon = text.indexOf(':')
  if (colon <= 0) return { ok: false, issue: 'format' }
  const scheme = text.slice(0, colon).trim()
  if (!isPeppolScheme(scheme)) return { ok: false, issue: 'format' }
  if (!(CUSTOMER_PEPPOL_SCHEMES as readonly string[]).includes(scheme)) return { ok: false, issue: 'scheme' }

  let identifier = normalizePeppolIdentifier(scheme, text.slice(colon + 1))
  if (!identifier) return { ok: false, issue: 'format' }
  if (scheme === '0007') {
    const orgNumber = normalizeOrgNumber(identifier)
    if (!orgNumber) return { ok: false, issue: 'org_number' }
    if (!isLegalPersonOrgNumber(orgNumber)) return { ok: false, issue: 'personal_number' }
    identifier = orgNumber
  } else if (scheme === '0088' && !isValidGln(identifier)) {
    return { ok: false, issue: 'gln' }
  }

  const participant = peppolParticipantSchema.safeParse({ scheme, identifier })
  if (!participant.success) return { ok: false, issue: 'format' }
  return { ok: true, peppolId: `${participant.data.scheme}:${participant.data.identifier}`, participant: participant.data }
}

/**
 * A GLN (GS1 Global Location Number, Peppol scheme 0088): thirteen digits,
 * the last the GS1 check digit (weights 1 and 3 from the left, the sum's
 * complement to the next ten). Peppol refuses a 0088 identifier that fails it
 * (PEPPOL-COMMON-R040, fatal), so a mistyped GLN is caught where it is typed
 * instead of at the access point.
 */
export function isValidGln(value: string | null | undefined): boolean {
  if (typeof value !== 'string' || !/^\d{13}$/.test(value)) return false
  let sum = 0
  for (let i = 0; i < 12; i += 1) sum += Number(value[i]) * (i % 2 === 0 ? 1 : 3)
  return (10 - (sum % 10)) % 10 === Number(value[12])
}

/** What the sender rule reads from the company settings. */
export interface PeppolSenderSettings {
  org_number: string | null
  entity_type?: string | null
  peppol_gln?: string | null
}

export type PeppolSenderResult =
  | { ok: true; participant: PeppolParticipant }
  | { ok: false; code: 'PEPPOL_REGISTRATION_ORG_NUMBER_REQUIRED' | 'PEPPOL_SENDER_GLN_REQUIRED' }

/**
 * Who a company is on the Peppol network when it sends: the seller's
 * EndpointID (BT-34) and the sender the access point routes from.
 *
 * - A company with an organisationsnummer of its own sends as 0007 and that
 *   number.
 * - A company whose organisationsnummer is the owner's personnummer (an
 *   enskild firma, or any number shaped like a personnummer) sends as 0088
 *   and its own GLN (company_settings.peppol_gln), never as the personnummer:
 *   DIGG advises a sole trader to use a GLN so the personnummer stays out of
 *   Peppol's routing metadata. Without a valid GLN it cannot send.
 *
 * Receiving is not decided here: a registration publishes the company in the
 * Peppol directory, and only a legal person registers
 * (peppol-registration.ts, preparePeppolParticipant).
 */
export function peppolSenderParticipant(settings: PeppolSenderSettings): PeppolSenderResult {
  // Every e-invoice names the seller's organisationsnummer as its legal
  // registration (BT-30), a sole trader's included, checked as the export
  // checks it (Luhn, SE-R-013): without a valid one there is nothing to
  // send, whatever the GLN.
  const orgNumber = normalizeOrgNumber(settings.org_number)
  if (orgNumber === null) return { ok: false, code: 'PEPPOL_REGISTRATION_ORG_NUMBER_REQUIRED' }
  if (sendsPeppolAsGln(settings)) {
    const gln = settings.peppol_gln?.trim() ?? ''
    return isValidGln(gln)
      ? { ok: true, participant: { scheme: '0088', identifier: gln } }
      : { ok: false, code: 'PEPPOL_SENDER_GLN_REQUIRED' }
  }
  return { ok: true, participant: { scheme: '0007', identifier: orgNumber } }
}

/**
 * Whether the company sends as its GLN rather than its organisationsnummer:
 * its legal form uses the owner's personnummer as org number, or the stored
 * number is not a legal person's. The settings page offers the GLN field
 * exactly then.
 */
export function sendsPeppolAsGln(settings: Pick<PeppolSenderSettings, 'org_number' | 'entity_type'>): boolean {
  if (isEntityType(settings.entity_type) && usesPersonnummerAsOrgNumber(settings.entity_type)) return true
  const orgNumber = orgNumberKey(settings.org_number)
  return orgNumber !== null && !isLegalPersonOrgNumber(orgNumber)
}

/**
 * Where an e-invoice to a buyer is addressed: the buyer's EndpointID (BT-49)
 * and the recipient the access point looks up and delivers to. The
 * customer's own Peppol ID when the card holds one, else scheme 0007 with
 * the buyer's organisationsnummer. A stored ID that cannot be read is a
 * refusal, never the org number instead: a buyer with several units can be
 * registered under both, and the org number reaches another unit.
 */
export function buyerPeppolParticipant(
  peppolId: string | null | undefined,
  orgNumber: string,
): { ok: true; participant: PeppolParticipant } | { ok: false; issue: CustomerPeppolIdIssue } {
  if (!peppolId?.trim()) return { ok: true, participant: { scheme: '0007', identifier: orgNumber } }
  const parsed = parseCustomerPeppolId(peppolId)
  return parsed.ok ? { ok: true, participant: parsed.participant } : parsed
}
