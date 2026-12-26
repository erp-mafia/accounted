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

/** What the user has in the card, and the card as it was before: they differ in what the user has changed and not saved. */
export interface TaxAdjustmentEdit {
  before: TaxAdjustmentDraft
  draft: TaxAdjustmentDraft
}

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

/**
 * What the card shows: what is saved, and over it only what the user has
 * changed. What somebody else saves meanwhile shows everywhere else. A tick
 * or an amount changed back is no change, nor is an amount written another
 * way: it stands as it is typed until another one is saved.
 */
export function withTaxAdjustmentEdit(saved: TaxAdjustmentDraft, edit: TaxAdjustmentEdit | null): TaxAdjustmentDraft {
  if (!edit) return saved
  const { before, draft } = edit
  const shown = { ...saved, detectedAccounts: { ...saved.detectedAccounts } }
  for (const field of AMOUNT_FIELDS) {
    const changed = !equalOre(nonNegativeAmount(draft[field]), nonNegativeAmount(before[field]))
    if (changed || saved[field] === before[field]) shown[field] = draft[field]
  }
  for (const [account, ticked] of Object.entries(draft.detectedAccounts)) {
    if (before.detectedAccounts[account] !== ticked) shown.detectedAccounts[account] = ticked
  }
  return shown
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

/** Whether the two hold another amount, another tick, or other accounts. */
export function taxAdjustmentsDiffer(a: SaveTaxAdjustmentsInput, b: SaveTaxAdjustmentsInput): boolean {
  const accounts = Object.keys({ ...a.detectedAccounts, ...b.detectedAccounts })
  return (
    AMOUNT_FIELDS.some((field) => !equalOre(a.manualAdjustments[field], b.manualAdjustments[field])) ||
    accounts.some((account) => a.detectedAccounts[account] !== b.detectedAccounts[account])
  )
}

function nonNegativeAmount(value: string): number {
  const parsed = parseAmountInput(value)
  return parsed !== null && parsed >= 0 ? parsed : 0
}
