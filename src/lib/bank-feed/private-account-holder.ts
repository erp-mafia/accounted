import type { AisParty } from '@accounted/connect-contract'
import type { SupabaseClient } from '@supabase/supabase-js'
import { normalizeSignerPersonalNumber } from '@/lib/auth/bankid-signer'
import { isEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { effectiveOrgNumber, readCompanyIdentityRows } from '@/lib/company/org-number'
import { expandPersonnummerTo12 } from '@/lib/invariants/personal-number-shape'

/**
 * Who the bank waits for on a private bank agreement of a company whose
 * organisationsnummer is its owner's personnummer (an enskild firma): the
 * owner. In the private context a bank call names no company, only a person,
 * and the person acting may be someone else (a consultant at a byrå, a
 * colleague), whose own number would name the wrong BankID (crm#1298 for a
 * consent, issue #4875 for a payment). The one home for both doors that name
 * that person; each decides where the owner may stand in.
 */

/**
 * The bank feed's answer (lib/bank-feed/party.ts), as it has always been: the
 * owner's personnummer in 12 digits, from the company's ten-digit
 * organisationsnummer with its century guessed, when the company row's legal
 * form is one whose number is a personnummer. Null for a corporate agreement,
 * for every other form, and when the company row cannot be read.
 */
export async function privateAccountHolder(supabase: SupabaseClient, companyId: string, orgNumber: string, accountContext: AisParty['accountContext']): Promise<string | null> {
  if (accountContext !== 'private') return null
  const { data } = await supabase.from('companies').select('entity_type').eq('id', companyId).maybeSingle()
  const entityType = (data as { entity_type?: unknown } | null)?.entity_type
  if (!isEntityType(entityType) || !usesPersonnummerAsOrgNumber(entityType)) return null
  return normalizeSignerPersonalNumber(orgNumber)
}

/**
 * The owner as a payment through a self-hosted installation's connector key
 * needs it (lib/payments/orders/party.ts). The connector service reaches a
 * private agreement there only with the BankID of the person the company's
 * listed number belongs to, so the owner is read strictly, and a company
 * whose owner cannot be read is said to be one, with the reason:
 *
 * - legal_form_rows_disagree: the settings row (what Inställningar writes)
 *   and the company row (the onboarding copy, what the bank feed reads) both
 *   name a legal form, and not the same one. Which the company is cannot be
 *   told.
 * - legal_form: no form, or one whose organisationsnummer is not a
 *   personnummer.
 * - org_number: the number effectiveOrgNumber counts is no living person's:
 *   none, a 16 prefix, a year before 1900, a birth date after today, a wrong
 *   check digit.
 *
 * The owner's twelve digits are as the number is stored: a stated century as
 * written, a ten-digit number with the usual guess. `read: false` says the
 * rows could not be read at all.
 */
export type AccountOwner =
  | { read: true; owner: string }
  | { read: true; owner: null; reason: 'legal_form_rows_disagree' | 'legal_form' | 'org_number' }
  | { read: false }

export async function readAccountOwner(supabase: SupabaseClient, companyId: string, now: Date = new Date()): Promise<AccountOwner> {
  let rows
  try {
    rows = await readCompanyIdentityRows(supabase, companyId)
  } catch {
    // Not dropped: read: false is the answer, and the payment party refuses
    // a signing with an error to try again.
    return { read: false }
  }
  const forms = [rows.settings?.entity_type, rows.company?.entity_type].filter((form) => form !== null && form !== undefined && form !== '')
  if (new Set(forms).size > 1) return { read: true, owner: null, reason: 'legal_form_rows_disagree' }
  const form = forms[0]
  if (!isEntityType(form) || !usesPersonnummerAsOrgNumber(form)) return { read: true, owner: null, reason: 'legal_form' }
  // As written: a stated century counts, a ten-digit number gets the usual
  // guess, and a year before 1900 (a 16 or 18 prefix, a plus that reaches it)
  // or a wrong check digit is no person's number.
  const owner = normalizeSignerPersonalNumber(effectiveOrgNumber(rows.settings?.org_number, rows.company?.org_number))
  if (!owner || bornAfter(owner, now)) return { read: true, owner: null, reason: 'org_number' }
  return { read: true, owner }
}

/**
 * Whether a twelve-digit personnummer names a birth date after today: a
 * stated century later than the most recent birth date not after today with
 * the same ten digits (expandPersonnummerTo12's guess) names no one alive.
 */
function bornAfter(personalNumber: string, now: Date): boolean {
  const latest = expandPersonnummerTo12(personalNumber.slice(2), now)
  return latest !== null && Number(personalNumber) > Number(latest)
}
