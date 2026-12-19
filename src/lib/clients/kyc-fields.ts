/**
 * The fields of a byrå's kundkännedom record of a client company
 * (public.byra_client_kyc, migration 20261207001500), for the client list and
 * its drawer. No zod here: the client component imports this module, and the
 * request schema lives in ./kyc.ts.
 *
 * What each field documents, under Lag (2017:630) om åtgärder mot penningtvätt
 * och finansiering av terrorism:
 *   - risk_level, risk_reason: the customer's risk profile (2 kap. 3 §);
 *   - pep, pep_note: a politically exposed customer or beneficial owner
 *     (3 kap. 10 §) and the measures taken when so (3 kap. 19 §);
 *   - purpose: the purpose and nature of the business relationship (3 kap. 12 §);
 *   - identity_methods, identity_note: how identity was checked (3 kap. 7 §);
 *   - beneficial_owners: the company's own beneficial owner assessment in force
 *     then (3 kap. 8 §), linked by the database, never copied;
 *   - register_check: the byrå's own search in Bolagsverket's registers, the
 *     least an investigation of the beneficial owner must be (3 kap. 8 §),
 *     linked by the database (public.byra_client_register_checks).
 */

import type { RegisterFacts } from '@/lib/company-lookup/register-facts'

/** Mirrors byra_client_kyc_risk_level. */
export const KYC_RISK_LEVELS = ['low', 'normal', 'high'] as const
export type KycRiskLevel = (typeof KYC_RISK_LEVELS)[number]

/** Mirrors byra_client_kyc_identity_methods; 'other' needs identity_note. */
export const KYC_IDENTITY_METHODS = ['registry_extract', 'bankid', 'id_document', 'other'] as const
export type KycIdentityMethod = (typeof KYC_IDENTITY_METHODS)[number]

/** /clients?kyc=<company id> opens the client list on that client's kundkännedom (the mail when a client link is done). */
export const CLIENTS_KYC_PARAM = 'kyc'

/** The longest text field the table takes (its CHECKs: 1 to 2000 characters). */
export const KYC_TEXT_MAX_LENGTH = 2000

/** The company's beneficial owner assessment (LRVH 2:1) a record links to. */
export interface KycBeneficialOwners {
  assessment_id: string
  assessed_on: string
  conclusion: 'owners_identified' | 'no_beneficial_owner'
  /** The owners' names as the assessment holds them; empty when it found none. */
  names: string[]
}

/** What Bolagsverket's registers said when the byrå read them for the client. Names only, never a personnummer. */
export interface KycRegisterCheck {
  id: string
  facts: RegisterFacts
  /** The day it was read in Sweden (YYYY-MM-DD). */
  checked_on: string
}

/** A byrå's reads of the registers when they are used up (lib/clients/register-allowance.ts). */
export interface RegisterLimit {
  /** The reads the byrå had this cycle. */
  allowance: number
  /** Whether one more client whose firmatecknare identifies gives one more read. */
  can_earn: boolean
  /** The day new reads come (YYYY-MM-DD). */
  frees_on: string
}

/** What asking the registers about one client answers. */
export type RegisterCheckAnswer =
  | { status: 'checked'; check: KycRegisterCheck }
  /** The registers hold no company under the client's number. */
  | { status: 'not_found' }
  /** No number the registers know a company by (an enskild firma, or none entered). */
  | { status: 'not_applicable' }
  | ({ status: 'limit_reached' } & RegisterLimit)

/** One kundkännedom record, as the drawer shows it. */
export interface KycRecord {
  id: string
  risk_level: KycRiskLevel
  risk_reason: string
  pep: boolean
  pep_note: string | null
  purpose: string
  identity_methods: KycIdentityMethod[]
  identity_note: string | null
  /** Null when the company had no assessment when the record was made. */
  beneficial_owners: KycBeneficialOwners | null
  /** Null when the byrå had not read the registers when the record was made. */
  register_check: KycRegisterCheck | null
  /** Who made it: their name or e-mail, null when it cannot be read. */
  created_by_name: string | null
  created_at: string
  /** The day it was made in Sweden (YYYY-MM-DD), so the server and the browser show the same day. */
  made_on: string
}

/** A client's kundkännedom: the records newest first (the first is in force) and what a new one would link to. */
export interface ClientKycView {
  records: KycRecord[]
  /** The company's latest beneficial owner assessment now, null when it has none and for a former client, which takes no new record. */
  beneficial_owners: KycBeneficialOwners | null
  /** The byrå's latest register check of the client, which a new record links to while it is recent; null when there is none and for a former client. */
  register_check: KycRegisterCheck | null
  /**
   * Whether a new record offers to read the registers: the client is a legal
   * person the registers know by its number, the caller may write, and there
   * is no check, or the latest is older than REGISTER_CHECK_FRESH_DAYS or of
   * another number.
   */
  register_check_due: boolean
  /** The caller may make a new record: a viewer of the client reads only. */
  can_write: boolean
  /**
   * The client's own answer on its connect link (public.client_connect_identities):
   * who identified with BankID, when, whether the register lists them as
   * signing for the company, and their answer to the PEP question. Input to
   * the byrå's assessment, which stays the byrå's. Null when nobody has
   * identified on a link.
   */
  client_answer: ClientKycAnswer | null
  /** What the client company is set up for, which words a first suggestion of the byrå's assignment; null for a former client and a caller who makes no record. */
  set_up_for: ClientSetUp | null
  /**
   * What the client's own books say (lib/clients/kyc-books.ts): `none` when
   * nothing is booked that says anything, null when they were not read (a
   * former client, a caller who makes no record, or the read failed).
   */
  books: KycBooks | 'none' | null
}

/** What a client's books say for its kundkännedom, in kronor, over one fiscal year or the part of it gone by. */
export interface KycBooks {
  from: string
  to: string
  /** Nettoomsättning (NETTOOMSATTNING_RANGES). */
  sales: number
  /** The part of it booked as sold abroad. */
  sales_abroad: number
  /** What went into the till (isKassaAccount). */
  cash_in: number
}

/** The parts of the bookkeeping the client company is set up for (company_settings). */
export interface ClientSetUp {
  vat: boolean
  salaries: boolean
}

/** A person's own BankID identification and PEP answer on the client connect link. */
export interface ClientKycAnswer {
  name: string
  signatory: boolean
  /** The day they identified in Sweden (YYYY-MM-DD). */
  identified_on: string
  /** Null when they identified but did not answer the question. */
  pep: boolean | null
  /** Which post, in their own words, when the answer is yes. */
  pep_note: string | null
}

/** The record in force of a client, for the client list's column. */
export interface KycSummary {
  created_at: string
  /** The day it was made in Sweden (YYYY-MM-DD). */
  made_on: string
  risk_level: KycRiskLevel
  pep: boolean
}

/** Whether a client's answer waits for the byrå's assessment: answered, and no record made after it. */
export function awaitsAssessment(answeredAt: string | undefined, record: Pick<KycSummary, 'created_at'> | null): boolean {
  if (!answeredAt) return false
  return record === null || Date.parse(answeredAt) > Date.parse(record.created_at)
}

/**
 * A company the byrå team made kundkännedom of that is no longer one of its
 * live clients, for Tidigare klienter: it moved off the team or its owner
 * deleted it. The records stay readable for the team's owners and admins
 * (5 kap. 3 §).
 */
export interface FormerKycClient {
  companyId: string
  name: string
  orgNumber: string | null
  /** How the relationship ended: the company left the team, which keeps no date, or its owner deleted it on `on`, the day in Sweden (YYYY-MM-DD). */
  ended: { kind: 'left' } | { kind: 'deleted'; on: string }
  /** The team's record in force (the newest). */
  kyc: KycSummary
}
