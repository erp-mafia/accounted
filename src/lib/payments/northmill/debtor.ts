import type { SupabaseClient } from '@supabase/supabase-js'
import { cashAccountFetchBank } from '@/lib/cash-accounts/labels'
import type { DebtorResolution } from '@/lib/payments/orders/debtor'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { resolveNorthmillSource } from './mapped-accounts'

/** Null means another bank: its existing provider and IBAN rules still apply. */
export async function loadNorthmillDebtor(client: SupabaseClient, companyId: string, accountId: string): Promise<DebtorResolution | null> {
  const { data, error } = await client.from('cash_accounts').select('name,bank_name,bank_connection_id,kind').eq('company_id', companyId).eq('id', accountId).maybeSingle()
  if (error) throw error
  if (!data || cashAccountFetchBank(data) !== 'northmill') return null
  const resolved = await resolveNorthmillSource(client, companyId, accountId)
  if (!resolved.ok) return { ok: false, reason: resolved.reason === 'account_disabled' ? 'account_disabled' : resolved.reason === 'not_sek' ? 'not_sek' : 'bank_not_supported' }
  const source = resolved.source
  // Savings withdrawals are prepared as mapped own transfers, not supplier payments.
  if (source.native_ocr) return { ok: false, reason: 'bank_not_supported' }
  return { ok: true, debtor: { iban: source.iban || '', bban: null, bic: '', name: source.name, currency: 'SEK',
    bank_name: source.bank_name, psu_type: 'business', northmill: source } }
}

/** An approved invoice's frozen native source must still be the same mapped account. */
export async function nativeInvoiceSourceCurrent(client: SupabaseClient, companyId: string, order: PaymentOrderRow) {
  const current = await loadNorthmillDebtor(client, companyId, order.cash_account_id)
  const frozen = order.debtor_snapshot.northmill, source = current?.ok ? current.debtor.northmill : null
  return Boolean(source && frozen && Object.keys(source).length === Object.keys(frozen).length &&
    Object.entries(source).every(([key, value]) => value === frozen[key as keyof typeof frozen]))
}
