/**
 * The company's accounts as a bank payment sees them: whether a payment can
 * leave from each (debtor.ts resolveDebtor) and in which account context it
 * would be made (debtor.ts paymentAccountContext), which decides whether the
 * company's verification stands in the way (readiness.ts).
 *
 * No provider registry here: the worklist reads it too.
 */

import { northmillPaymentsEnabled } from '@/lib/payments/northmill/flags'
import { loadNorthmillDebtor } from '@/lib/payments/northmill/debtor'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationOutcome } from '@/lib/operations/types'
import { accountMessageMax } from '@/lib/payments/account-message'
import { needsPlusgiroAccount, nordeaPlusgiroAccount, plusgiroAccountRequiredEn, plusgiroAccountRequiredSv } from '@/lib/payments/nordea-giro'
import { payingAccountName } from '@/lib/payments/paying-account-label'
import { paymentAccountContext, resolveDebtor, type DebtorResolution } from './debtor'
import type { PaymentAccountContext } from './readiness'

export interface PayableAccount {
  provider?: string

  id: string
  name: string | null
  ledger_account: string
  iban: string | null
  /** The bank behind the account, as its connection reports it; the mark and the signing step name it. */
  bank_name: string | null
  payable: boolean
  reason: Exclude<DebtorResolution, { ok: true }>['reason'] | null
  /** private for an account connected as the owner's personal agreement, else corporate. */
  account_context: PaymentAccountContext
  /**
   * The company's primary bank account (cash_accounts.is_primary): the one a
   * skattekonto inbetalning is booked against and the Skatteverket payment
   * file pays from, so the skattekonto payment dialog opens on it.
   */
  is_primary: boolean
  /**
   * Set only on an account no bankgiro or plusgiro number can be paid from
   * (nordea-giro.ts): the company's PlusGiro account, which can, or null when
   * none is connected. Absent on every account that pays giro numbers itself.
   */
  giro_account_id?: string | null
  /**
   * Set only where the bank takes a shorter message than others on a payment
   * to a Swedish bank account (accountMessageMax): its longest one. The forms
   * hold it while the person types. Absent elsewhere.
   */
  account_message_max?: number
  /**
   * Set (true) only where a payment from the account is signed by the
   * company's owner alone (availability.ts, withOwnerSigns): the signing says
   * whose BankID it takes. Absent elsewhere, hosted included.
   */
  owner_must_sign?: true
  /**
   * Set (true) with owner_must_sign where the person asking has their own
   * number on file with the owner's ten digits, so the server is sure of the
   * owner's twelve digits without anything typed: the signing then asks for
   * no number. Never the number itself.
   */
  owner_signs?: true
}

export async function readPaymentAccounts(client: SupabaseClient, companyId: string, preferred?: 'open_payments' | 'northmill'): Promise<PayableAccount[]> {
  const { data, error } = await client
    .from('cash_accounts')
    .select('id, name, ledger_account, iban, currency, enabled, is_primary, bank_connection:bank_connections(bank_name, bic, affiliated_aspsp_id, psu_type)')
    .eq('company_id', companyId)
    // A payment file is paid from a bank account; a company card never pays
    // one (it carries no IBAN either, so this is defense in depth).
    .eq('kind', 'bank')
    .order('ledger_account', { ascending: true })
  if (error) throw error
  const accounts = await Promise.all(((data ?? []) as unknown as Array<{
    id: string
    name: string | null
    ledger_account: string
    iban: string | null
    currency: string
    enabled: boolean
    is_primary: boolean | null
    bank_connection: { bank_name: string | null; bic: string | null; affiliated_aspsp_id: string | null; psu_type: string | null } | null
  }>).map(async (a): Promise<PayableAccount> => {
    const native = northmillPaymentsEnabled(companyId) ? await loadNorthmillDebtor(client, companyId, a.id) : null
    const debtor = native ?? resolveDebtor(a, a.bank_connection)
    const payable = debtor.ok && !(preferred === 'northmill' && !native)
    const messageMax = debtor.ok ? accountMessageMax(debtor.debtor.bic) : null
    return {
      ...(native ? { provider: 'northmill' as const } : {}),
      id: a.id,
      name: a.name,
      ledger_account: a.ledger_account,
      iban: a.iban,
      bank_name: native ? 'Northmill' : a.bank_connection?.bank_name ?? null,
      payable,
      reason: debtor.ok ? payable ? null : 'bank_not_supported' : debtor.reason,
      account_context: paymentAccountContext(a.bank_connection?.psu_type),
      is_primary: a.is_primary === true,
      ...(debtor.ok && needsPlusgiroAccount('bankgiro', debtor.debtor) ? { giro_account_id: null } : {}),
      ...(messageMax !== null ? { account_message_max: messageMax } : {}),
    }
  }))
  const plusgiro = nordeaPlusgiroAccount(accounts)
  return accounts.map((a) => (plusgiro && a.giro_account_id === null ? { ...a, giro_account_id: plusgiro.id } : a))
}

/**
 * The refusal of a payment to a giro number from an account Nordea pays none
 * from, as every door answers it: the company's PlusGiro account by name when
 * one is connected, and by id for an API caller or an agent to pay from.
 * approved: the payment is made and approved already, and is cancelled first.
 */
export async function plusgiroAccountRequired(
  client: SupabaseClient,
  companyId: string,
  details: Record<string, unknown> = {},
  approved = false,
): Promise<Extract<OperationOutcome<never>, { ok: false }>> {
  const instead = nordeaPlusgiroAccount(await readPaymentAccounts(client, companyId))
  const name = instead ? payingAccountName(instead) : null
  return {
    ok: false,
    code: 'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED',
    messageSv: plusgiroAccountRequiredSv(name, approved),
    messageEn: plusgiroAccountRequiredEn(name, approved),
    details: { ...details, suggested_cash_account_id: instead?.id ?? null },
  }
}
