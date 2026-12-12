import type { AisParty } from '@accounted/connect-contract'
import type { SupabaseClient } from '@supabase/supabase-js'
import { normalizeSignerPersonalNumber } from '@/lib/auth/bankid-signer'
import { isEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { sameOrgNumber } from '@/lib/invariants/org-number'
import { personalNumberDigits } from '@/lib/invariants/personal-number-shape'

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
 * The owner of a private agreement as the connector service decides it, for
 * a payment through a self-hosted installation's connector key
 * (lib/payments/orders/party.ts): the company's ten-digit
 * organisationsnummer, the key its list holds, when it is a person's
 * number: a real birth date, or a samordningsnummer day, and a valid check
 * digit. Those ten digits are the owner's. The legal form is not read: the
 * number alone is what the service holds the key to. Null when the number is
 * no person's, and then no private agreement can pay for the company.
 */
export function accountOwnerKey(orgKey: string | null): string | null {
  if (!orgKey) return null
  // The usual century, only to read the date and the check digit.
  const twelve = normalizeSignerPersonalNumber(orgKey)
  return twelve !== null && isCalendarDay(twelve) ? orgKey : null
}

/**
 * The owner's twelve digits where they are certain without anything typed:
 * the acting person's own number on file, when it has the owner's ten digits.
 * A stored number never is: a century typo in it can still name a living
 * person, and nothing would ever ask again. Null otherwise: a signing then
 * asks the person to type the owner's number.
 */
export async function certainOwnerNumber(ownerKey: string, ownNumber: () => Promise<string | null>): Promise<string | null> {
  const mine = await ownNumber()
  return mine && sameOrgNumber(mine, ownerKey) ? mine : null
}

/**
 * The owner's twelve digits for a call that starts no signing (a cancel, a
 * status read with no number kept for its payments), where nobody can be
 * asked and the service takes only the owner: the certain number, else the
 * stored organisationsnummer when it states a century (twelve digits, or a
 * plus) that a living person can have (born no more than 120 years ago and
 * not after today), else the usual guess from the ten digits. Each source is
 * read only when the one before it gave nothing.
 */
export async function likelyOwnerNumber(
  ownerKey: string,
  ownNumber: () => Promise<string | null>,
  storedNumber: () => Promise<string | null>,
  now: Date = new Date(),
): Promise<string | null> {
  const certain = await certainOwnerNumber(ownerKey, ownNumber)
  if (certain) return certain
  const written = await storedNumber()
  const stated = written ? statedOwnerNumber(written, ownerKey, now) : null
  return stated ?? normalizeSignerPersonalNumber(ownerKey)
}

/**
 * The twelve digits of a typed number that is the owner's: as typed when it
 * states its own century (twelve digits, or the plus of a person past 100),
 * else the certain number's century, else the usual guess the typed ten
 * digits already carry. A stored century is not used: it may be a typo.
 */
export async function typedOwnerNumber(
  written: string,
  typed: string,
  certain: () => Promise<string | null>,
): Promise<string> {
  if (statesCentury(written)) return typed
  return (await certain()) ?? typed
}

/** Whether a written personnummer states its own century: twelve digits, or a plus. */
function statesCentury(written: string): boolean {
  return personalNumberDigits(written).length === 12 || written.includes('+')
}

/** A stored number that states its century, when that century is one a living person can have; else null. */
function statedOwnerNumber(written: string, ownerKey: string, now: Date): string | null {
  if (!statesCentury(written)) return null
  const twelve = normalizeSignerPersonalNumber(written)
  if (!twelve || !sameOrgNumber(twelve, ownerKey) || !isCalendarDay(twelve)) return null
  const born = Number(birthDay(twelve))
  const today = Number(todayIsoStockholm(now).replace(/-/g, ''))
  return born <= today && born > today - 120 * 10000 ? twelve : null
}

/** The birth date of a twelve-digit personnummer as YYYYMMDD: a samordningsnummer's day less its 60. */
function birthDay(twelve: string): string {
  const day = Number(twelve.slice(6, 8))
  return `${twelve.slice(0, 6)}${String(day > 60 ? day - 60 : day).padStart(2, '0')}`
}

/** Whether a twelve-digit personnummer's birth date is a day of the calendar. */
function isCalendarDay(twelve: string): boolean {
  const date = birthDay(twelve)
  const [year, month, day] = [Number(date.slice(0, 4)), Number(date.slice(4, 6)), Number(date.slice(6, 8))]
  const at = new Date(Date.UTC(year, month - 1, day))
  return at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day
}
