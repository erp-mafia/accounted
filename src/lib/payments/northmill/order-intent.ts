import { createHash } from 'node:crypto'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { normalizeBankNumber } from '@/lib/payments/bank-account'
import { multiplyOre } from '@/lib/money'
import { NORTHMILL_TRANSFER_CAPABILITIES } from './transfer-capabilities'
import type { TransferAccountSnapshot } from './transfer-plan'

export function northmillOrderIntent(order: PaymentOrderRow, organizationNumber: string, attempt = 1) {
  const from = order.transfer_snapshot?.from ?? (order.debtor_snapshot as typeof order.debtor_snapshot & { northmill?: TransferAccountSnapshot }).northmill
  if (!from || order.provider !== 'northmill' || order.currency !== NORTHMILL_TRANSFER_CAPABILITIES.currency) throw new Error('NORTHMILL_ORDER_UNSUPPORTED')
  const accountNumber = from.native_ocr || normalizeBankNumber(from.account)
  if (!accountNumber) throw new Error('NORTHMILL_ACCOUNT_REQUIRED')
  const mapping = { cashAccountId: from.cash_account_id, ledgerAccount: from.ledger_account }
  let destination: { number: string; savings: boolean; clearing: string | null } | null = null
  let payee: Record<string, unknown>
  if (order.payee_type === 'own_account') {
    const to = order.transfer_snapshot?.to
    const number = to?.native_ocr || normalizeBankNumber(to?.account)
    if (!to || !number) throw new Error('NORTHMILL_DESTINATION_REQUIRED')
    destination = { number, savings: Boolean(to.native_ocr), clearing: to.clearing }
    payee = { type: 'internal_account', accountId: 'unbound-destination', name: to.name,
      mapping: { cashAccountId: to.cash_account_id, ledgerAccount: to.ledger_account } }
  } else if (order.payee_type === 'bank_account') {
    payee = { type: 'bank_account', clearing: order.payee_clearing, account: order.payee_account, name: order.payee_name,
      ...(order.transfer_snapshot?.to ? { mapping: { cashAccountId: order.transfer_snapshot.to.cash_account_id,
        ledgerAccount: order.transfer_snapshot.to.ledger_account } } : {}) }
  } else if (order.payee_type === 'bankgiro' || order.payee_type === 'plusgiro') {
    payee = { type: order.payee_type, number: order.payee_type === 'bankgiro' ? order.payee_bankgiro : order.payee_plusgiro }
  } else throw new Error('NORTHMILL_PAYMENT_RAIL_UNSUPPORTED')
  const payload = { accountNumber, sourceClearing: from.clearing, ...(from.native_ocr ? { accountType: 'savings' } : {}), destination,
    intent: { companyId: order.company_id, orderId: order.id, organizationNumber, accountId: 'unbound',
      ...(attempt > 1 ? { attempt } : {}), amountOre: multiplyOre(Number(order.amount), 100), executionDate: order.requested_execution_date,
      ...(order.transfer_snapshot?.own_note ? { note: order.transfer_snapshot.own_note } : {}),
      debtorMapping: mapping, payee, reference: { type: order.reference_type, value: order.reference } } }
  return { payload, digest: createHash('sha256').update(JSON.stringify(payload)).digest('hex') }
}
