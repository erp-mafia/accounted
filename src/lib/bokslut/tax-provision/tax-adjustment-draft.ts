import { equalOre, parseAmountInput } from '@/lib/money'
import type { TaxAdjustmentItem } from '@/lib/reports/tax-adjustments'
import type { TaxAdjustmentSnapshot } from '../types'
import type { SaveTaxAdjustmentsInput } from './tax-adjustment-service'

/**
 * What the year-end step's "Skattemässiga justeringar" shows and sends. The
 * card is a client component: only types come from the server's modules.
 */
export interface TaxAdjustmentDraft {
  nonDeductibleExpenses: string
  nonTaxableIncome: string
  /** INK2S 4.14 a: outnyttjat underskott från föregående beskattningsår. */
  deficitCarryforward: string
  /** Keyed by account number, for the accounts the step shows; the detected list depends on the legal form. */
  detectedAccounts: Record<string, boolean>
}

/** The fields and ticks the user has changed and not saved. */
export type TaxAdjustmentChanges = Partial<TaxAdjustmentDraft>

const AMOUNT_FIELDS = ['nonDeductibleExpenses', 'nonTaxableIncome', 'deficitCarryforward'] as const

const emptyTaxDraft: TaxAdjustmentDraft = {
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

/** The card as it is saved. */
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

/** What in the card is other than saved. A tick or an amount changed back is no change. */
export function taxAdjustmentChanges(saved: TaxAdjustmentDraft, draft: TaxAdjustmentDraft): TaxAdjustmentChanges {
  const changes: TaxAdjustmentChanges = {}
  for (const field of AMOUNT_FIELDS) {
    if (draft[field] !== saved[field]) changes[field] = draft[field]
  }
  const ticks = Object.entries(draft.detectedAccounts).filter(([account, ticked]) => saved.detectedAccounts[account] !== ticked)
  if (ticks.length > 0) changes.detectedAccounts = Object.fromEntries(ticks)
  return changes
}

/**
 * What the card shows: what is saved, and over it only what the user has
 * changed. What somebody else saves meanwhile shows everywhere else.
 */
export function withTaxAdjustmentChanges(saved: TaxAdjustmentDraft, changes: TaxAdjustmentChanges): TaxAdjustmentDraft {
  return { ...saved, ...changes, detectedAccounts: { ...saved.detectedAccounts, ...changes.detectedAccounts } }
}

/** The card's amounts and ticks as the server takes them. */
export function taxAdjustmentInput(draft: TaxAdjustmentDraft): SaveTaxAdjustmentsInput {
  return {
    manualAdjustments: {
      nonDeductibleExpenses: nonNegativeAmount(draft.nonDeductibleExpenses),
      nonTaxableIncome: nonNegativeAmount(draft.nonTaxableIncome),
      deficitCarryforward: nonNegativeAmount(draft.deficitCarryforward),
    },
    detectedAccounts: draft.detectedAccounts,
  }
}

/**
 * Whether an amount or a tick shown as saved is another one in `now`. An
 * account that `now` does not hold has no balance left to adjust: its tick
 * changes no figure.
 */
export function taxAdjustmentsDiffer(shown: SaveTaxAdjustmentsInput, now: SaveTaxAdjustmentsInput): boolean {
  return (
    AMOUNT_FIELDS.some((field) => !equalOre(shown.manualAdjustments[field], now.manualAdjustments[field])) ||
    Object.entries(shown.detectedAccounts).some(([account, ticked]) => (now.detectedAccounts[account] ?? ticked) !== ticked)
  )
}

function nonNegativeAmount(value: string): number {
  const parsed = parseAmountInput(value)
  return parsed !== null && parsed >= 0 ? parsed : 0
}
