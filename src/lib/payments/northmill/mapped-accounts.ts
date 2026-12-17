import type { SupabaseClient } from '@supabase/supabase-js'
import { isAccountNumber } from '@/lib/invariants'
import { cashAccountFetchBank } from '@/lib/cash-accounts/labels'
import { fetchBankFromText } from '@/lib/cash-accounts/fetch-banks'
import { resolveDomesticBankAccount, normalizeBankNumber } from '@/lib/payments/bank-account'
import { NORTHMILL_TRANSFER_CAPABILITIES } from './transfer-capabilities'

interface MappedAccount {
  id: string
  name: string | null
  bank_name: string | null
  ledger_account: string
  enabled: boolean
  currency: string
  kind: 'bank' | 'card'
  bank_connection_id: string | null
  bank_connection: { bank_name: string | null } | null
  bban: string | null
  iban: string | null
  clearing_number: string | null
  account_number: string | null
  external_uid: string | null
  updated_at: string
}
export interface TransferAccountSnapshot {
  cash_account_id: string
  updated_at: string
  name: string
  ledger_account: string
  bank_name: string | null
  iban: string | null
  clearing: string | null
  account: string | null
  /** A Northmill savings account is identified by its bank-issued OCR, not a made-up bank number. */
  native_ocr: string | null
}
export type TransferRefusal = 'savings_immediate_only' | 'savings_message_too_long' | 'savings_own_destination_required' | 'invalid_input' | 'past_date' | 'account_not_found' | 'mapping_required' |
  'account_disabled' | 'not_sek' | 'not_northmill' | 'same_account' | 'routing_missing' | 'recipient_invalid' | 'mapping_changed' |
  'payout_type_required' | 'payout_type_employee' | 'payout_employee_required' | 'payout_not_covered'
export function snapshot(row: MappedAccount): TransferAccountSnapshot {
  const routing = resolveDomesticBankAccount(row.clearing_number, row.account_number)
  // Connected accounts' printable payee fields may name a DIFFERENT account. Use them only
  // when their exact canonical digits agree with the bank-reported physical BBAN.
  const physicalRouting = routing.ok && (!row.bank_connection_id ||
    normalizeBankNumber(row.bban) === `${routing.clearing4}${routing.accountDigits}`)
  return {
    cash_account_id: row.id, updated_at: row.updated_at, name: row.name || row.ledger_account, ledger_account: row.ledger_account,
    bank_name: row.bank_connection?.bank_name || row.bank_name, iban: row.iban,
    clearing: routing.ok && physicalRouting ? routing.clearing : null, account: routing.ok && physicalRouting ? routing.account : null,
    native_ocr: /^ocr:(\d{4,25})$/.exec(row.external_uid ?? '')?.[1] ?? null,
  }
}

export async function mappedAccounts(supabase: SupabaseClient, companyId: string, ids: string[]): Promise<
  { ok: true; rows: MappedAccount[] } | { ok: false; reason: TransferRefusal }
> {
  const { data, error } = await supabase.from('cash_accounts')
    .select('id,name,bank_name,ledger_account,enabled,currency,kind,iban,bban,bank_connection_id,bank_connection:bank_connections(bank_name),clearing_number,account_number,external_uid,updated_at')
    .eq('company_id', companyId).in('id', ids)
  if (error) throw Object.assign(new Error('Northmill transfer accounts could not be read'), { code: error.code })
  // Supabase's untyped client infers the to-one FK embed as an array; the actual relation is scalar.
  const rows = (data ?? []) as unknown as MappedAccount[]
  if (ids.some(id => !rows.some(row => row.id === id))) return { ok: false, reason: 'account_not_found' }
  if (rows.some(row => !row.enabled)) return { ok: false, reason: 'account_disabled' }
  if (rows.some(row => row.currency !== NORTHMILL_TRANSFER_CAPABILITIES.currency)) return { ok: false, reason: 'not_sek' }
  // The bank-kind cash-account CHECK already restricts its ledger class. Do not copy its BAS range.
  if (rows.some(row => row.kind !== 'bank' || !isAccountNumber(row.ledger_account))) return { ok: false, reason: 'mapping_required' }
  const ledgers = rows.map(row => row.ledger_account)
  const chart = await supabase.from('chart_of_accounts').select('account_number').eq('company_id', companyId)
    .eq('is_active', true).in('account_number', ledgers)
  if (chart.error) throw Object.assign(new Error('Northmill transfer ledger mappings could not be read'), { code: chart.error.code })
  const mapped = new Set((chart.data ?? []).map((row: { account_number: string }) => row.account_number))
  if (ledgers.some(ledger => !mapped.has(ledger))) return { ok: false, reason: 'mapping_required' }
  return { ok: true, rows }
}

export function routed(row: TransferAccountSnapshot) {
  return Boolean(row.clearing && row.account || fetchBankFromText(row.bank_name ?? '') === 'northmill' && row.native_ocr)
}

export async function resolveNorthmillSource(supabase: SupabaseClient, companyId: string, accountId: string) {
  const result = await mappedAccounts(supabase, companyId, [accountId])
  if (!result.ok) return result
  const row = result.rows[0]
  if (cashAccountFetchBank(row) !== 'northmill') return { ok: false as const, reason: 'not_northmill' as const }
  const source = snapshot(row)
  return routed(source) ? { ok: true as const, source } : { ok: false as const, reason: 'routing_missing' as const }
}

