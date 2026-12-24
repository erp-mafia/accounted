import type { TaxAdjustmentItem } from '@/lib/reports/tax-adjustments'
import type { TaxAdjustmentSnapshot } from '../types'

/**
 * What the year-end step's "Skattemässiga justeringar" shows and sends. Types
 * only are imported: the card is a client component.
 */
export interface TaxAdjustmentDraft {
  nonDeductibleExpenses: string
  nonTaxableIncome: string
  /** INK2S 4.14 a: outnyttjat underskott från föregående beskattningsår. */
  deficitCarryforward: string
  /** Keyed by account number, for the accounts the step shows; the detected list depends on the legal form. */
  detectedAccounts: Record<string, boolean>
}

export const emptyTaxDraft: TaxAdjustmentDraft = {
  nonDeductibleExpenses: '0',
  nonTaxableIncome: '0',
  deficitCarryforward: '0',
  detectedAccounts: {},
}

/** The detected accounts with a balance: what the user is asked about. */
export function shownTaxAdjustments(
  snapshot: Pick<TaxAdjustmentSnapshot, 'items'>,
): Array<TaxAdjustmentItem & { accountNumber: string }> {
  return snapshot.items.filter(
    (item): item is TaxAdjustmentItem & { accountNumber: string } =>
      item.source === 'detected' && item.accountNumber !== null && item.amount > 0,
  )
}

export function createTaxAdjustmentDraft(snapshot: TaxAdjustmentSnapshot | undefined): TaxAdjustmentDraft {
  if (!snapshot) return emptyTaxDraft
  const manual = (sourceKey: string) => String(snapshot.items.find((item) => item.sourceKey === sourceKey)?.amount ?? 0)
  return {
    nonDeductibleExpenses: manual('manual:non_deductible_expenses'),
    nonTaxableIncome: manual('manual:non_taxable_income'),
    deficitCarryforward: manual('manual:deficit_carryforward'),
    detectedAccounts: Object.fromEntries(shownTaxAdjustments(snapshot).map((item) => [item.accountNumber, item.included])),
  }
}
