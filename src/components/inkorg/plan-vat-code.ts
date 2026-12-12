import { isVoucherLineVatRate, type PurchaseVatCode } from '@/lib/bookkeeping/voucher-line-vat-code'
import type { OneClickLine, OneClickPlan } from '@/lib/operations/inkorg-one-click'

/**
 * The omvänd moms the plan found, as the momskod of a cost row: what an editor
 * opens with when the person books the purchase by hand. Null when the plan
 * carries none.
 */
export function planVatCode(plan: Pick<OneClickPlan, 'byHand'> | null): PurchaseVatCode | null {
  if (!plan?.byHand || !isVoucherLineVatRate(plan.byHand.rate)) return null
  return { code: { kind: plan.byHand.rcKind, rate: plan.byHand.rate }, notOnAccounts: plan.byHand.notOnAccounts }
}

/**
 * The plan's lines for the verifikat editor, null when it has none. A plan
 * that stopped before its VAT (the bank paid another amount than the invoice
 * says) holds the cost and the bank's account alone: its cost is then marked as
 * the row that carries the omvänd moms, which follows the amount the person
 * settles on. A plan with its moms lines holds it already.
 */
export function planEditorLines(
  plan: Pick<OneClickPlan, 'byHand' | 'lines'> | null,
): Array<OneClickLine & { role?: 'cost' }> | null {
  if (!plan?.lines.length) return null
  if (!planVatCode(plan) || plan.lines.length !== 2) return plan.lines
  return plan.lines.map((line) => (line.debit_amount > 0 ? { ...line, role: 'cost' } : line))
}
