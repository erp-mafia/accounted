import { createHash } from 'node:crypto'
import type { OperationContext } from '@/lib/operations/types'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { roundOre } from '@/lib/money'

export interface SettlementLeg { id: string; date: string; amount: number; description: string | null; journal_entry_id: string; import_source: string; currency: string }
export interface SettlementPair { debit: SettlementLeg; credit: SettlementLeg; digest: string }
export async function northmillSettlementPairs(ctx: OperationContext, orderId: string) {
  const loaded = await ctx.supabase.from('payment_orders').select('*').eq('company_id', ctx.companyId).eq('id', orderId).maybeSingle()
  if (loaded.error) throw loaded.error
  const order = loaded.data as PaymentOrderRow | null
  if (!order || order.provider !== 'northmill' || order.transfer_snapshot?.kind !== 'internal') return null
  const to = order.transfer_snapshot.to
  if (!to || !['accepted', 'executed'].includes(order.status) || !order.signed_at) return { order, pairs: [] as SettlementPair[] }
  const read = (accountId: string, amount: number) => fetchAllRows<SettlementLeg>(({ from, to }) => ctx.supabase.from('transactions')
    .select('id,date,amount,description,journal_entry_id,import_source,currency').eq('company_id', ctx.companyId)
    .eq('cash_account_id', accountId).eq('amount', amount).eq('currency', order.currency).eq('is_ignored', false)
    .not('journal_entry_id', 'is', null).gte('date', order.requested_execution_date).order('date', { ascending: false }).range(from, to))
  const [debits, credits] = await Promise.all([read(order.cash_account_id, -roundOre(Number(order.amount))), read(to.cash_account_id, roundOre(Number(order.amount)))])
  const official = (row: SettlementLeg) => ['enable_banking', 'open_payments'].includes(row.import_source) || row.import_source?.startsWith('csv_')
  const pairs = debits.filter(official).flatMap(debit => credits.filter(credit => official(credit) && credit.journal_entry_id === debit.journal_entry_id).map(credit => ({
    debit, credit, digest: createHash('sha256').update(JSON.stringify({ orderId, review: order.transfer_snapshot?.digest, debit, credit })).digest('hex'),
  })))
  return { order, pairs }
}
