/**
 * The steps of the nine-step årsredovisning a person has approved
 * (annual_report_step_approvals): one row per company, räkenskapsår and step,
 * with the fingerprint of what the step showed then (flow/fingerprint.ts).
 *
 * A working note for the people preparing the document, never a gate: no
 * check, lock or filing reads it. The page compares each stored fingerprint
 * with the step as it reads now, so a change in the books or an edited text
 * makes the step read as not approved again.
 *
 * Vercel ships this code minutes before the migration creating the table is
 * applied: until then a read answers "nothing approved" and an approval
 * answers ARSREDOVISNING_STEP_APPROVALS_NOT_READY instead of a 500.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { ANNUAL_REPORT_APPROVABLE_STEP_KEYS, isApprovableStepKey, type ApprovableStepKey } from './flow/steps'

export const StepApprovalSchema = z
  .object({
    step_key: z.enum(ANNUAL_REPORT_APPROVABLE_STEP_KEYS),
    fingerprint: z.string().trim().min(1).max(128),
  })
  .strict()

export const StepApprovalWithdrawSchema = z.object({
  step_key: z.enum(ANNUAL_REPORT_APPROVABLE_STEP_KEYS),
})

export interface StepApprovalView {
  step_key: ApprovableStepKey
  fingerprint: string
  approved_at: string
  approved_by: string | null
}

export type StepApprovalFailure = { ok: false; code: 'ARSREDOVISNING_STEP_APPROVALS_NOT_READY' }

/** The table is missing (42P01) or not in PostgREST's schema cache yet (PGRST205). */
const MISSING_TABLE_CODES = new Set(['42P01', 'PGRST205'])

function isMissingTable(error: unknown): boolean {
  return MISSING_TABLE_CODES.has(String((error as { code?: unknown } | null)?.code ?? ''))
}

function toView(row: {
  step_key: string
  fingerprint: string
  approved_at: string
  approved_by: string | null
}): StepApprovalView | null {
  if (!isApprovableStepKey(row.step_key)) return null
  return {
    step_key: row.step_key,
    fingerprint: row.fingerprint,
    approved_at: row.approved_at,
    approved_by: row.approved_by,
  }
}

/** The approved steps of one räkenskapsår, empty while the table is not there yet. */
export async function listStepApprovals(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<StepApprovalView[]> {
  const { data, error } = await supabase
    .from('annual_report_step_approvals')
    .select('step_key, fingerprint, approved_at, approved_by')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
  if (error) {
    if (isMissingTable(error)) return []
    throw error
  }
  return (data ?? []).flatMap((row) => {
    const view = toView(row)
    return view ? [view] : []
  })
}

/** Approve a step as it reads now, in the approver's own name; a second approval replaces the first. */
export async function approveStep(
  supabase: SupabaseClient,
  params: {
    companyId: string
    fiscalPeriodId: string
    userId: string
    stepKey: ApprovableStepKey
    fingerprint: string
  },
): Promise<{ ok: true; approval: StepApprovalView } | StepApprovalFailure> {
  const { data, error } = await supabase
    .from('annual_report_step_approvals')
    .upsert(
      {
        company_id: params.companyId,
        fiscal_period_id: params.fiscalPeriodId,
        step_key: params.stepKey,
        fingerprint: params.fingerprint,
        approved_by: params.userId,
        approved_at: new Date().toISOString(),
      },
      { onConflict: 'company_id,fiscal_period_id,step_key' },
    )
    .select('step_key, fingerprint, approved_at, approved_by')
    .single()
  if (error) {
    if (isMissingTable(error)) return { ok: false, code: 'ARSREDOVISNING_STEP_APPROVALS_NOT_READY' }
    throw error
  }
  const approval = data ? toView(data) : null
  if (!approval) throw new Error('Failed to save the step approval: no row returned')
  return { ok: true, approval }
}

/** Withdraw a step's approval. Withdrawing one that is not there is not an error. */
export async function withdrawStepApproval(
  supabase: SupabaseClient,
  params: { companyId: string; fiscalPeriodId: string; stepKey: ApprovableStepKey },
): Promise<{ ok: true } | StepApprovalFailure> {
  const { error } = await supabase
    .from('annual_report_step_approvals')
    .delete()
    .eq('company_id', params.companyId)
    .eq('fiscal_period_id', params.fiscalPeriodId)
    .eq('step_key', params.stepKey)
  if (error) {
    if (isMissingTable(error)) return { ok: false, code: 'ARSREDOVISNING_STEP_APPROVALS_NOT_READY' }
    throw error
  }
  return { ok: true }
}
