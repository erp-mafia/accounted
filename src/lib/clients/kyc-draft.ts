/**
 * The words a byrå's new assessment of a client starts from: facts the drawer
 * already holds (what Bolagsverket's registers said, the client's own answer,
 * its books), put as sentences the byrå reads and changes. Only facts, never a view of the
 * risk: the level is the byrå's own judgement of what it knows about the
 * client (Lag 2017:630 2 kap. 3 §), so nothing here proposes one.
 *
 * Pure, so the drawer can redo the words as the answers change. The sentences
 * live in the messages (`clients.kyc_reason_*`); this names which apply.
 */
import type { RegisterFacts } from '@/lib/company-lookup/register-facts'
import { formatKronor } from '@/lib/utils'
import type { ClientSetUp, KycBooks } from './kyc-fields'

/** A registered business longer than this stays with the register's answer, whole, and out of the reason. */
const BUSINESS_MAX_LENGTH = 160

const BUSINESS_LEAD = /^(?:(?:bolaget|föreningen|stiftelsen)\s+(?:ska|skall|har till föremål att)\s+|(?:föremålet för )?bolagets verksamhet (?:är|ska vara|skall vara)(?: att)?\s+)(?:(?:bedriva|idka|utöva)\s+)?/i
const BUSINESS_TAIL = /[\s,]*(?:samt|och|jämte|ävensom)\s+(?:idka\s+|bedriva\s+)?(?:annan\s+)?(?:därmed|där\s?med)\s+(?:förenlig|sammanhängande|jämförlig)\s+verksamhet\.?\s*$/i

/**
 * The registered business without the phrases nearly every registration
 * carries ("Bolaget ska bedriva ... samt därmed förenlig verksamhet"), or null
 * when nothing short is left to say.
 */
export function shortBusiness(business: string | null | undefined): string | null {
  const text = (business ?? '').trim().replace(/\s+/g, ' ')
  const short = text.replace(BUSINESS_TAIL, '').replace(BUSINESS_LEAD, '').replace(/[\s.]+$/, '')
  if (!short || short.length > BUSINESS_MAX_LENGTH) return null
  return short.charAt(0).toLocaleUpperCase('sv') + short.slice(1)
}

/** The register's band in numbers: "Mer än 50 % till och med 75 %" is from 50 to 75, "Mer än 75 %" from 75. Null when it is worded some other way. */
export function ownerShare(extent: string | null): { from: string; to: string | null } | null {
  const band = /^mer än (\d{1,3}) ?%(?: till och med (\d{1,3}) ?%)?$/i.exec((extent ?? '').trim())
  return band ? { from: band[1]!, to: band[2] ?? null } : null
}

/** What the register says about the company that a reader should weigh: it is not active, or it holds remarks. */
export function companyStandsOut(facts: Pick<RegisterFacts, 'active' | 'remarks'>): boolean {
  return !facts.active || (facts.remarks?.length ?? 0) > 0
}

/**
 * From this share of the sales the cash draws the byrå's eye. A hint of ours,
 * not a limit of the act, which names cash-intensive business without one
 * (Lag 2017:630 2 kap. 5 § 2).
 */
const CASH_STANDS_OUT_SHARE = 0.1

/** An amount of the books in words: "412 000 kr". The öre say nothing here. */
export function wholeKronor(amount: number): string {
  return formatKronor(Math.round(amount))
}

/** Whether so much goes into the till that the byrå should say how it sees it. */
export function cashStandsOut(books: Pick<KycBooks, 'cash_in' | 'sales'>): boolean {
  return books.cash_in > 0 && books.cash_in >= books.sales * CASH_STANDS_OUT_SHARE
}

/** The share of the sales that went abroad in whole percent, at least one when there are any; null when there are none. */
export function abroadPercent(books: Pick<KycBooks, 'sales' | 'sales_abroad'>): number | null {
  if (books.sales_abroad <= 0 || books.sales <= 0) return null
  return Math.min(100, Math.max(1, Math.round((books.sales_abroad / books.sales) * 100)))
}

export interface KycDraftInput {
  /** What the registers said; null while they have not been read. */
  facts: RegisterFacts | null
  /** The PEP answer as the form has it. */
  pep: 'yes' | 'no' | ''
  /** Who answered the question on the client's link, while the form still holds their answer. */
  answeredBy: string | null
  /** What the client's books say; null when they say nothing or were not read. */
  books: KycBooks | null
}

export type KycReasonSentence =
  | { key: 'kyc_reason_business'; values: { business: string } }
  | { key: 'kyc_reason_owners'; values: { count: number } }
  | { key: 'kyc_reason_owners_none' }
  | { key: 'kyc_reason_pep_no' }
  | { key: 'kyc_reason_pep_no_answered'; values: { name: string } }
  | { key: 'kyc_reason_pep_yes' }
  | { key: 'kyc_reason_not_active' }
  | { key: 'kyc_reason_remarks'; values: { remarks: string } }
  | { key: 'kyc_reason_remarks_none' }
  | { key: 'kyc_reason_cash'; values: { amount: string } }
  | { key: 'kyc_reason_cash_none' }
  | { key: 'kyc_reason_abroad'; values: { percent: number } }

/**
 * The facts a reason starts from, in reading order. Empty until the registers
 * are read and the question is answered: a reason that rests on less is the
 * byrå's to write.
 */
export function reasonSentences({ facts, pep, answeredBy, books }: KycDraftInput): KycReasonSentence[] {
  if (!facts || pep === '') return []
  const business = shortBusiness(facts.business)
  const owners = facts.beneficial_owners.owners.length
  const remarks = facts.remarks ?? []
  const abroad = books && abroadPercent(books)
  return [
    ...(business ? [{ key: 'kyc_reason_business' as const, values: { business } }] : []),
    owners > 0 ? { key: 'kyc_reason_owners', values: { count: owners } } : { key: 'kyc_reason_owners_none' },
    pep === 'yes' ? { key: 'kyc_reason_pep_yes' } : answeredBy ? { key: 'kyc_reason_pep_no_answered', values: { name: answeredBy } } : { key: 'kyc_reason_pep_no' },
    ...(facts.active ? [] : [{ key: 'kyc_reason_not_active' as const }]),
    ...(remarks.length > 0
      ? [{ key: 'kyc_reason_remarks' as const, values: { remarks: remarks.map((r) => r.text.replace(/[\s.]+$/, '')).join(', ') } }]
      : // Null: the register did not answer about the status, which is not the same as no remarks.
        facts.active && facts.remarks !== null
        ? [{ key: 'kyc_reason_remarks_none' as const }]
        : []),
    ...(books ? [books.cash_in > 0 ? { key: 'kyc_reason_cash' as const, values: { amount: wholeKronor(books.cash_in) } } : { key: 'kyc_reason_cash_none' as const }] : []),
    ...(abroad ? [{ key: 'kyc_reason_abroad' as const, values: { percent: abroad } }] : []),
  ]
}

/** What most asks for a word from the byrå in its reason, if anything. */
export function drawsAttention({ facts, pep, books }: Pick<KycDraftInput, 'facts' | 'pep' | 'books'>): 'pep' | 'company' | 'owners' | 'cash' | null {
  if (pep === 'yes') return 'pep'
  if (facts && companyStandsOut(facts)) return 'company'
  if (facts && facts.beneficial_owners.owners.length === 0) return 'owners'
  return books && cashStandsOut(books) ? 'cash' : null
}

/** The suggestion of the byrå's assignment, from what the client company is set up for. */
export function suggestedAssignmentKey(setUp: ClientSetUp): 'kyc_assignment_books' | 'kyc_assignment_vat' | 'kyc_assignment_salaries' | 'kyc_assignment_vat_salaries' {
  if (setUp.vat) return setUp.salaries ? 'kyc_assignment_vat_salaries' : 'kyc_assignment_vat'
  return setUp.salaries ? 'kyc_assignment_salaries' : 'kyc_assignment_books'
}
