/**
 * The paying side of a bank payment: the company's own account and its bank.
 *
 * A payment API addresses the bank by BIC (Open Payments' X-BicFi). The
 * account's bank connection names it first: an Open Payments connection
 * stores the BIC of the bank the provider read the account from, the very
 * identifier every payment call sends, so a bank outside the tables below
 * (Lunar, for one) pays as its reads do (crm#1314). An Enable Banking
 * connection stores none; then the tables decide: a Swedish IBAN carries a
 * three-digit bank code right after the check digits, the start of the
 * bank's clearing series, so the clearing table the salary payment file
 * already trusts (lookupBicByClearing) resolves it, and the bank name of the
 * connection is the fallback for banks outside that table. An account whose
 * bank cannot be named confidently is refused, never guessed.
 */

import type { TransferAccountSnapshot } from '@/lib/payments/northmill/transfer-plan'
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { normalizeIban } from '@/lib/cash-accounts/ledger-slots'
import { isValidIban } from '@/lib/payments/payment-details'
import { isSveaBankIban, lookupBicByBankName, lookupBicByClearing, SVEA_BANK_BICS } from '@/lib/payments/bank-account'

export interface DebtorAccountSource {
  iban: string | null
  currency: string
  name: string | null
  enabled: boolean
}

/** What the paying account's bank connection knows about the bank behind it; null for an account with no connection. */
export interface DebtorConnectionSource {
  bank_name: string | null
  /** The bank's BIC as the connection's provider names it (Open Payments: the X-BicFi of every call); null on Enable Banking connections. */
  bic?: string | null
  /** The sparbank (or Ölands Bank) behind a shared BIC, as the Open Payments connection stores it; null elsewhere. */
  affiliated_aspsp_id?: string | null
  /** 'business' or 'personal': the account context chosen when the bank was connected. */
  psu_type?: string | null
}

export interface DebtorSnapshot {
  northmill?: TransferAccountSnapshot

  iban: string
  bban: string | null
  bic: string
  name: string | null
  currency: string
  bank_name: string | null
  /** Sent as X-AffiliatedASPSP-ID on every payment call; absent on snapshots taken before 2026-10-14. */
  affiliated_aspsp_id?: string | null
  /** Decides the account context of every payment call (personal: private, else corporate); absent on older snapshots. */
  psu_type?: string | null
}

/**
 * The account context of a payment call from the connection's psu_type: an
 * enskild firma whose bank agreement is the owner's private one connected as
 * 'personal' pays as 'private'; everything else, unknown included, as
 * 'corporate'. Mirrors accountContextOf in lib/bank-feed/party.ts so a
 * payment and the reads of the same account tell the bank the same thing.
 */
export function paymentAccountContext(psuType: string | null | undefined): 'corporate' | 'private' {
  return psuType === 'personal' ? 'private' : 'corporate'
}

export type DebtorResolution =
  | { ok: true; debtor: DebtorSnapshot }
  | { ok: false; reason: 'account_disabled' | 'not_sek' | 'iban_missing' | 'bank_unknown' | 'bank_not_supported' }

/**
 * Ålandsbanken Sverige (2026-11-30, crm#2361): every payment from it so far
 * was created at the bank and then refused after the person approved it, on
 * the provider's own page ("AC02: Debtor account number invalid or
 * missing"), so the person never came back here. None has gone through.
 */
const ALANDSBANKEN_BIC = 'AABASESS'

/**
 * Northmill (2026-12-19, crm#2774): every payment from it so far, to
 * suppliers, salaries and the skattekonto alike, was refused by the bank or
 * the provider (SERVICE_INVALID) after the person approved it. None has gone
 * through. Reading the account works and is not affected.
 */
const NORTHMILL_BIC = 'NOHLSESS'

/**
 * Banks, by 8-character BIC, that the payment provider does not pay from.
 * Svea Bank (2026-10-25, crm#1424): Open Payments hides it from its bank
 * catalogue, so the bank lookup that comes before every payment answers 404
 * PRODUCT_UNKNOWN and the person met the refusal only after approving.
 * Connect carries Svea by hand for reading, not for payments, and payments
 * from it are unconfirmed. Ålandsbanken: see ALANDSBANKEN_BIC. Northmill: see
 * NORTHMILL_BIC. An account at such a bank is refused here, so every list says
 * why and no prepare starts.
 */
const PAYMENT_PROVIDER_UNREACHED_BICS: ReadonlySet<string> = new Set([...SVEA_BANK_BICS, ALANDSBANKEN_BIC, NORTHMILL_BIC])

/** BIC for a Swedish IBAN from its bank code, or null when the code is not confidently known. */
export function bicFromSwedishIban(iban: string): string | null {
  const normalized = normalizeIban(iban)
  if (!normalized?.startsWith('SE') || normalized.length !== 24) return null
  const bankCode = normalized.slice(4, 7)
  return lookupBicByClearing(`${bankCode}0`)
}

/** The connection's own BIC in the form a payment call carries (8 or 11 characters), or null when it stores none. */
export function connectionBic(connection: DebtorConnectionSource | null): string | null {
  const bic = (connection?.bic ?? '').replace(/\s/g, '').toUpperCase()
  return /^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(bic) ? bic : null
}

export function resolveDebtor(account: DebtorAccountSource, connection: DebtorConnectionSource | null): DebtorResolution {
  if (!account.enabled) return { ok: false, reason: 'account_disabled' }
  if ((account.currency ?? '').toUpperCase() !== 'SEK') return { ok: false, reason: 'not_sek' }
  if (!account.iban || !isValidIban(account.iban)) return { ok: false, reason: 'iban_missing' }
  const iban = normalizeIban(account.iban) as string
  const bankName = connection?.bank_name ?? null
  const bic = connectionBic(connection) ?? bicFromSwedishIban(iban) ?? lookupBicByBankName(bankName)
  // A Svea account with no BIC to go by is still Svea (crm#2071): named, not unknown.
  if (!bic) return { ok: false, reason: isSveaBankIban(iban) ? 'bank_not_supported' : 'bank_unknown' }
  if (PAYMENT_PROVIDER_UNREACHED_BICS.has(bic.slice(0, 8))) return { ok: false, reason: 'bank_not_supported' }
  return {
    ok: true,
    debtor: {
      iban,
      bban: null,
      bic,
      name: account.name,
      currency: 'SEK',
      bank_name: bankName,
      // Enable Banking connections store no affiliate: null, nothing is derived.
      affiliated_aspsp_id: connection?.affiliated_aspsp_id ?? null,
      psu_type: connection?.psu_type ?? null,
    },
  }
}

/**
 * The company's account a payment leaves from, as the debtor snapshot an
 * order carries: the cash account and the bank connection behind it, through
 * resolveDebtor. 'not_found' for an account the company does not have. Every
 * prepare reads it here (supplier invoices, the skattekonto), so they pay
 * from an account by one rule.
 */
export async function loadDebtor(
  supabase: SupabaseClient,
  companyId: string,
  cashAccountId: string,
): Promise<DebtorResolution | { ok: false; reason: 'not_found' }> {
  const { data: account, error } = await supabase
    .from('cash_accounts')
    .select('id, iban, currency, name, enabled, bank_connection:bank_connections(bank_name, bic, affiliated_aspsp_id, psu_type)')
    .eq('id', cashAccountId)
    .eq('company_id', companyId)
    .maybeSingle()
  // Unread is not "the company has no such account".
  if (error) throw dbError(error)
  if (!account) return { ok: false, reason: 'not_found' }
  const acct = account as unknown as DebtorAccountSource & { bank_connection: DebtorConnectionSource | null }
  return resolveDebtor(acct, acct.bank_connection)
}
