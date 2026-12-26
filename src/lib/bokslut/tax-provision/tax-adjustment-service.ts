import type { SupabaseClient } from '@supabase/supabase-js'
import { equalOre, roundOre } from '@/lib/money'
import type { TaxAdjustmentSnapshot } from '../types'
import type { EntityType } from '@/types'
import { usesInk2 } from '@/lib/company/entity-type'
import { lossCarryforwardEnabledFor } from '@/lib/env/loss-carryforward-switch'
import { loadRegisterDeficit } from '../loss-carryforward/register'
import {
  buildTaxAdjustmentItems,
  loadPersistedTaxAdjustments,
  loadTaxAdjustmentTrialBalance,
  resolveFormForAdjustments,
  summarizeTaxAdjustments,
} from '@/lib/reports/tax-adjustments'

/**
 * The detection itself (which BAS accounts are adjusted, and how) lives in
 * the ledger kernel, lib/reports/tax-adjustments.ts, so the NE-bilaga reads
 * the same rule. This block adds the underskottsregister and the save.
 */
export {
  MEMBERSHIP_FEE_ACCOUNT,
} from '@/lib/reports/tax-adjustments'

export interface SaveTaxAdjustmentsInput {
  manualAdjustments: {
    nonDeductibleExpenses: number
    nonTaxableIncome: number
    /** INK2S 4.14 a: prior years' unused deficit to deduct this year. */
    deficitCarryforward: number
  }
  /**
   * Keyed by account number: the user's choice for each account they were
   * shown. Nothing is stored for an account missing from the map, so what is
   * booked there later follows the rule.
   */
  detectedAccounts: Record<string, boolean>
}

export async function loadTaxAdjustmentSnapshot(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  entityType?: EntityType,
): Promise<TaxAdjustmentSnapshot> {
  const form = await resolveFormForAdjustments(supabase, companyId, entityType)
  // The underskottsregister (IL 40 kap.) is read only where its switch is on
  // and the form files INK2; everywhere else 4.14 a is the manual entry alone.
  const registerOpen = form !== null && lossCarryforwardEnabledFor(companyId) && usesInk2(form)
  const [trialBalance, persisted, register] = await Promise.all([
    loadTaxAdjustmentTrialBalance(supabase, companyId, fiscalPeriodId),
    loadPersistedTaxAdjustments(supabase, companyId, fiscalPeriodId),
    registerOpen ? loadRegisterDeficit(supabase, companyId, fiscalPeriodId) : Promise.resolve(null),
  ])

  // With a register row for the year, 4.14 a is the register's (4.14 a less
  // the spärrar on 4.14 b and c); a saved manual figure that differs from it
  // is an override and wins, and the snapshot says so.
  const { items, deficitOverridden } = buildTaxAdjustmentItems(
    form,
    trialBalance.rows,
    persisted,
    register ? register.deductible : null,
  )
  const snapshot: TaxAdjustmentSnapshot = summarizeTaxAdjustments(items)
  if (!registerOpen) return snapshot
  return { ...snapshot, lossRegister: { row: register, overridden: deficitOverridden } }
}

export async function saveTaxAdjustments(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  userId: string,
  input: SaveTaxAdjustmentsInput,
  entityType?: EntityType,
): Promise<void> {
  const form = await resolveFormForAdjustments(supabase, companyId, entityType)
  const [current, saved] = await Promise.all([
    loadTaxAdjustmentSnapshot(supabase, companyId, fiscalPeriodId, form ?? undefined),
    loadPersistedTaxAdjustments(supabase, companyId, fiscalPeriodId),
  ])
  // The figure the register already gives is not stored as an override, so
  // a later change in the register flows into this year; a different figure
  // is stored and wins (loadTaxAdjustmentSnapshot).
  const registerRow = current.lossRegister?.row ?? null
  const deficitCarryforward =
    registerRow && equalOre(roundOre(input.manualAdjustments.deficitCarryforward), registerRow.deductible)
      ? 0
      : input.manualAdjustments.deficitCarryforward

  // The step shows the accounts with a balance, and a row is saved at the
  // amount its account had: what is booked there later is new to the person
  // (sinceSaved). An account without one, reversed before or while the step
  // was open, keeps its answer: a tick at 0 kr, an untick with the amount
  // saved for it before or 1 öre, for at 0 kr it is no choice (isSavedChoice).
  const savedRows = new Map(saved.map((row) => [row.source_key, row]))

  const rows = [
    ...current.items.flatMap((item) => {
      if (item.source !== 'detected' || !item.accountNumber) return []
      const before = savedRows.get(item.sourceKey)
      const answer = input.detectedAccounts[item.accountNumber]
      if (answer === undefined && !before?.included) return []
      const amount = answer === undefined ? 0 : item.amount
      return [{
        company_id: companyId,
        user_id: userId,
        fiscal_period_id: fiscalPeriodId,
        adjustment_type: item.adjustmentType,
        source: 'detected',
        source_key: item.sourceKey,
        description: item.description,
        account_number: item.accountNumber,
        amount: amount === 0 && answer === false ? Number(before?.amount) || 0.01 : amount,
        included: answer ?? true,
      }]
    }),
    {
      company_id: companyId,
      user_id: userId,
      fiscal_period_id: fiscalPeriodId,
      adjustment_type: 'non_deductible_expense',
      source: 'manual',
      source_key: 'manual:non_deductible_expenses',
      description: 'Ytterligare ej avdragsgilla kostnader',
      account_number: null,
      amount: roundOre(input.manualAdjustments.nonDeductibleExpenses),
      included: input.manualAdjustments.nonDeductibleExpenses > 0,
    },
    {
      company_id: companyId,
      user_id: userId,
      fiscal_period_id: fiscalPeriodId,
      adjustment_type: 'non_taxable_income',
      source: 'manual',
      source_key: 'manual:non_taxable_income',
      description: 'Ej skattepliktiga intäkter',
      account_number: null,
      amount: roundOre(input.manualAdjustments.nonTaxableIncome),
      included: input.manualAdjustments.nonTaxableIncome > 0,
    },
    {
      company_id: companyId,
      user_id: userId,
      fiscal_period_id: fiscalPeriodId,
      adjustment_type: 'deficit_carryforward',
      source: 'manual',
      source_key: 'manual:deficit_carryforward',
      description: 'Outnyttjat underskott från föregående beskattningsår',
      account_number: null,
      amount: roundOre(deficitCarryforward),
      included: deficitCarryforward > 0,
    },
  ]

  const { error } = await supabase
    .from('fiscal_period_tax_adjustments')
    .upsert(rows, { onConflict: 'company_id,fiscal_period_id,source_key' })

  if (error) {
    throw new Error(`Failed to save tax adjustments: ${error.message}`)
  }
}

/**
 * INK2S 4.9 (buildings, markanläggningar and mark on their tax plan) is a
 * tax adjustment like the ones above, and 4.17-4.18 (the deductions on those
 * plans through the year end) are read from the same plans; re-exported here
 * so the declaration reads them through this module.
 */
export {
  loadAccumulatedTaxDeductions,
  loadBuildingTaxAdjustment,
  type AccumulatedTaxDeductions,
} from '@/lib/bokslut/assets/building-tax-service'
