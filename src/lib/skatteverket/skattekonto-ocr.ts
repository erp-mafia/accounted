/**
 * OCR-nummer for Skatteverket Skattekonto payments.
 *
 * Companies pay tax (skatt + arbetsgivaravgifter + F-skatt + slutlig skatt etc.)
 * to Bankgiro 5050-1055 with an OCR reference. The reference identifies which
 * Skattekonto receives the credit; Skatteverket applies it to the most recent
 * declared liability.
 *
 * Format (per Skatteverket "Referensnummer (OCR) för inbetalning till
 * skattekonto"):
 *   - The person-, samordnings- or organisationsnummer in its TWELVE-digit
 *     form: an organisationsnummer carries the "16" prefix (5544668808 →
 *     165544668808), a personnummer its century (880225-1234 → 198802251234)
 *   - Followed by a single Luhn check digit
 *   - Total: 13 digits
 *
 * Example: 554466-8808 → "165544668808" + check digit "7" = "1655446688087"
 *
 * The twelve-digit form is the same "redovisare" identity the AGI and moms
 * APIs take, so it is built with the shared `toRedovisare12` converter rather
 * than a second local rule: the payment reference and the declaration it pays
 * must never disagree about who the taxpayer is.
 *
 * Reference: https://www.skatteverket.se/privat/etjansterochblanketter/allaetjanster/tjanster/ocrberakning
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { EntityType } from '@/types'
import { luhnCheckDigit, luhnValidate } from '@/lib/bankgiro/luhn'
import { dbError } from '@/lib/errors/db-error'
import { toRedovisare12 } from '@/lib/invariants/org-number'

/** Bankgiro number for all payments to Skattekontot. */
export const SKATTEKONTO_BANKGIRO = '5050-1055'

/**
 * Skatteverket's own organisationsnummer: the payee a bank-app payment code
 * to the skattekonto names (lib/payments/bank-app-qr.ts). The same number is
 * its Peppol id, 0007:2021005448 (swedish-e-invoicing skill,
 * references/legal-and-regulatory.md).
 */
export const SKATTEVERKET_ORG_NUMBER = '202100-5448'

/**
 * The skattekonto extension caches Skatteverket's own saldo response here
 * (same shape the reconciliation engine reads). Core reads the row directly
 * rather than importing the extension: core must never import `@/extensions/*`.
 */
const SKATTEVERKET_EXTENSION_ID = 'skatteverket'
const BALANCE_SNAPSHOT_KEY = 'skattekonto_balance_snapshot'

/**
 * Compute the Skattekontot OCR reference for a company.
 *
 * Accepts org_number/personnummer in any common Swedish format
 * ("556012-3456", "5560123456", "19880225-1234", "198802251234"); a stored
 * century is kept.
 *
 * @throws {FilingIdentityError} when the number does not fit the legal form:
 * 16 in front of a birth date is a valid reference for nobody.
 */
export function generateSkattekontoOcr(
  orgOrPersonnummer: string,
  entityType: EntityType,
): string {
  return ocrOfRedovisare(toRedovisare12(orgOrPersonnummer, entityType))
}

/** The OCR of a taxpayer whose twelve-digit identity is in hand. */
export function ocrOfRedovisare(redovisare: string): string {
  return redovisare + luhnCheckDigit(redovisare).toString()
}

/**
 * The OCR Skatteverket reported could not be read. Its own class, so a caller
 * that answers "no OCR number" for a company without one can tell it apart.
 */
export class ReportedOcrUnreadError extends Error {
  /** The SQLSTATE, which decides whether the failure is answered as transient. */
  readonly code?: string
  constructor(error: unknown) {
    const { message, code } = dbError(error)
    super(message, { cause: error })
    this.name = 'ReportedOcrUnreadError'
    this.code = code
  }
}

/**
 * The OCR to print on a payment file, preferring the one Skatteverket itself
 * reported over the one we derive.
 *
 * `saldo.ocrNummer` comes straight out of the skattekonto API and is the
 * authoritative reference for the account we actually sync, which the derived
 * value can only approximate: it also covers identities our converter has no
 * rule for (samordningsnummer, GD-nummer) and companies whose stored
 * org_number has drifted from the skattekonto they are connected to.
 *
 * Falls back to {@link generateSkattekontoOcr} when no snapshot exists (the
 * Skatteverket extension is off or never synced) or the cached value fails a
 * Luhn check. A snapshot that could not be read throws
 * (ReportedOcrUnreadError): the derived value may name another skattekonto
 * than the one Skatteverket reported, and the money would go there.
 */
export async function resolveSkattekontoOcr(
  supabase: SupabaseClient,
  companyId: string,
  orgOrPersonnummer: string,
  entityType: EntityType,
): Promise<string> {
  const reported = await readReportedOcr(supabase, companyId)
  return reported ?? generateSkattekontoOcr(orgOrPersonnummer, entityType)
}

/** The OCR Skatteverket reported with the synced saldo, or null without a usable one. Throws ReportedOcrUnreadError. */
export async function readReportedOcr(
  supabase: SupabaseClient,
  companyId: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('extension_data')
    .select('value')
    .eq('company_id', companyId)
    .eq('extension_id', SKATTEVERKET_EXTENSION_ID)
    .eq('key', BALANCE_SNAPSHOT_KEY)
    .maybeSingle()

  if (error) throw new ReportedOcrUnreadError(error)
  if (!data?.value) return null

  const value = data.value as { saldo?: { ocrNummer?: unknown } }
  const raw = value.saldo?.ocrNummer
  if (typeof raw !== 'string') return null

  // Bankgirot accepts 2-25 digit OCR references; anything else in the cache is
  // not something we can put on a payment file, so fall back to the computed
  // value rather than shipping it.
  const digits = raw.replace(/\D/g, '')
  if (digits.length < 2 || digits.length > 25) return null

  return luhnValidate(digits) ? digits : null
}

/**
 * The saldo Skatteverket last reported for the skattekonto (positive = money
 * on the account), from the same snapshot, with when it was fetched; null
 * without a snapshot or a readable saldo. Information for a person deciding
 * what to pay in: nothing is netted against it.
 */
export async function readReportedSkattekontoSaldo(
  supabase: SupabaseClient,
  companyId: string,
): Promise<{ saldo: number; fetched_at: string | null } | null> {
  const { data, error } = await supabase
    .from('extension_data')
    .select('value')
    .eq('company_id', companyId)
    .eq('extension_id', SKATTEVERKET_EXTENSION_ID)
    .eq('key', BALANCE_SNAPSHOT_KEY)
    .maybeSingle()
  if (error || !data?.value) return null
  const value = data.value as { saldo?: { saldoSkatteverket?: unknown }; fetchedAt?: unknown }
  const saldo = Number(value.saldo?.saldoSkatteverket)
  if (value.saldo?.saldoSkatteverket === null || value.saldo?.saldoSkatteverket === undefined || !Number.isFinite(saldo)) return null
  const fetchedAt = typeof value.fetchedAt === 'number' ? new Date(value.fetchedAt).toISOString() : null
  return { saldo, fetched_at: fetchedAt }
}
