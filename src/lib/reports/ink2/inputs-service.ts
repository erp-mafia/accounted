import { filesIncomeReturn, resolveCompanyEntityType } from '@/lib/company/entity-type'
import { loadReportPeriod } from '@/lib/reports/filing-report-service'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { revisionSuggestion } from './arsredovisning-upplysningar'
import {
  loadInk2Inputs,
  patchInk2Inputs,
  validateInk2InputsPatch,
  type Ink2DeclarationInputs,
  type Ink2InputIssue,
  type Ink2InputsBody,
} from './inputs'

/** The saved inputs and what the year-end step prefills an unanswered question with. */
export interface Ink2InputsView extends Ink2DeclarationInputs {
  suggestions: {
    /** From the årsredovisning's auditor data: a revisionsberättelse is required (true) or not (false); null when not stated. */
    revision: boolean | null
  }
}

/**
 * The INK2 inputs' rules, behind the dashboard route: the period is the
 * company's, the company files INK2, and every value is one a user may enter.
 * Reading needs only the first.
 */

export async function getInk2DeclarationInputs(
  ctx: OperationContext,
  periodId: string,
): Promise<OperationOutcome<Ink2InputsView>> {
  const period = await loadReportPeriod(ctx, periodId)
  if (!period.ok) return period
  const [inputs, revision] = await Promise.all([
    loadInk2Inputs(ctx.supabase, ctx.companyId, periodId),
    revisionSuggestion(ctx.supabase, ctx.companyId, periodId),
  ])
  return { ok: true, data: { ...inputs, suggestions: { revision } } }
}

function invalid(issues: Ink2InputIssue[]): OperationOutcome<never> {
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    messageSv: issues.map((issue) => issue.message).join(' '),
    details: { issues },
  }
}

/**
 * Set or clear the given codes and share sale answers; the codes and sales
 * left out keep their saved value.
 */
export async function patchInk2DeclarationInputs(
  ctx: OperationContext,
  periodId: string,
  body: Ink2InputsBody,
): Promise<OperationOutcome<Ink2DeclarationInputs>> {
  const period = await loadReportPeriod(ctx, periodId)
  if (!period.ok) return period
  const form = await resolveCompanyEntityType(ctx.supabase, ctx.companyId)
  if (filesIncomeReturn(form) !== 'INK2') return { ok: false, code: 'TAX_DECL_INK2_WRONG_LEGAL_FORM' }

  // Each entry on its own; the pairs are checked on the result. The answers'
  // shape is the body schema's; a verifikat that books no sale is ignored by
  // the declaration (./share-sales).
  const fieldValues = body.field_values ?? {}
  const issues = validateInk2InputsPatch(fieldValues)
  if (issues.length > 0) return invalid(issues)

  const result = await patchInk2Inputs(
    ctx.supabase,
    ctx.companyId,
    periodId,
    ctx.userId,
    fieldValues,
    body.share_sales ?? {},
    body.confirmed_against ?? {},
  )
  if (result.ok) return { ok: true, data: result.inputs }
  if (result.reason === 'invalid') return invalid(result.issues)
  if (result.reason === 'not_ready') {
    return { ok: false, code: 'CONFLICT', messageSv: 'Uppgifterna om försäljningar av aktier och andelar kan inte sparas just nu. Försök igen om en stund.' }
  }
  return { ok: false, code: 'CONFLICT', messageSv: 'Uppgifterna ändrades samtidigt på annat håll. Läs in sidan igen och försök på nytt.' }
}
