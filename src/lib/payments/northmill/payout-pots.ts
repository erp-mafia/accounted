import type { SupabaseClient } from '@supabase/supabase-js'
import { accountBalanceThrough } from '@/lib/bookkeeping/account-balance'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { DIVIDEND_LIABILITY_ACCOUNT } from '@/lib/bolaget/capital/types'
import { ownerSettlementAccount, resolveCompanyEntityType } from '@/lib/company/entity-type'
import { resolveExpenseLiabilityAccount } from '@/lib/expenses/payer'
import { multiplyOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { EntityType } from '@/types'
import { PAYOUT_TYPES, type PayoutPot, type PayoutPotType, type PayoutType } from './payout-types'

/** The payout being checked: it must not count against its own coverage. */
export type OwnPayout = { orderId?: string; idempotencyKey?: string }

type OpenPayout = {
  id: string
  idempotency_key: string
  amount: number | string
  transfer_snapshot: { payout_type?: PayoutType } | null
  debit: { journal_entry_id: string | null } | null
}

/** The liability accounts each pot is booked on. */
function potAccounts(entityType: EntityType): Record<PayoutPotType, string[]> {
  // One settlement account both ways is a debt to the owner. Separate ones
  // (enskild firma) are equity: nothing there is owed, so it covers no payout.
  const owed = ownerSettlementAccount(entityType, 'contribution') === ownerSettlementAccount(entityType, 'withdrawal')
  return {
    expense: [...new Set([...(owed ? [resolveExpenseLiabilityAccount(entityType, 'owner')] : []), resolveExpenseLiabilityAccount(entityType, 'employee')])],
    dividend: [DIVIDEND_LIABILITY_ACCOUNT],
    salary: [resolveAccountRole(PINNED_JURISDICTION, 'salary_liability')],
  }
}

/** What each pot holds, less the other payouts already under way. */
export async function payoutPots(
  supabase: SupabaseClient, companyId: string, today: string, own: OwnPayout = {},
): Promise<PayoutPot[]> {
  const [entityType, orders] = await Promise.all([
    resolveCompanyEntityType(supabase, companyId),
    // A payout holds its amount from the draft until its debit is booked: from then on the balance shows it.
    fetchAllRows<OpenPayout>(({ from, to }) => supabase.from('payment_orders')
      .select('id, idempotency_key, amount, transfer_snapshot, debit:transactions!payment_orders_matched_transaction_id_fkey(journal_entry_id)')
      .eq('company_id', companyId).eq('purpose', 'account_transfer').not('transfer_snapshot->>payout_type', 'is', null)
      .not('status', 'in', '(cancelled,failed,rejected)').order('id').range(from, to)
      // The untyped client infers the to-one embed as an array.
      .returns<OpenPayout[]>()),
  ])
  const open = orders.filter(order => !order.debit?.journal_entry_id
    && order.id !== own.orderId && order.idempotency_key !== own.idempotencyKey)
  const accounts = potAccounts(entityType)
  return Promise.all(PAYOUT_TYPES.filter(type => type !== 'other').map(async type => {
    const balances = await Promise.all(accounts[type].map(account => accountBalanceThrough(supabase, companyId, account, today)))
    if (balances.some(balance => balance === null)) throw new Error('Payout pot balance could not be read')
    // accountBalanceThrough is debit minus credit; a debt is a credit balance.
    const booked = balances.reduce<number>((sum, balance) => sum - multiplyOre(balance!, 100), 0)
    const reserved = open.filter(order => order.transfer_snapshot?.payout_type === type)
      .reduce((sum, order) => sum + multiplyOre(Number(order.amount), 100), 0)
    return { type, accounts: accounts[type], booked_ore: booked, reserved_ore: reserved, available_ore: booked - reserved }
  }))
}
