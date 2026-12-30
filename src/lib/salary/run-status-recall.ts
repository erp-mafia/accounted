/**
 * Stepping a salary run back one status, for correction before anything
 * legally binding has happened:
 *
 *   revert      : review   -> draft    (unlock the calculated run for editing)
 *   unapprove   : approved -> review   (recall the approval)
 *   unmark-paid : paid     -> approved (take back "Markera som betald")
 *
 * One implementation behind the dashboard routes
 * (POST /api/salary/runs/[id]/revert, /unapprove and /unmark-paid), the v1 operations
 * salary-runs.revert and salary-runs.unapprove and their MCP tools
 * (lib/operations/salary-run-lifecycle.ts). No amount is recomputed here:
 * a reverted run is recalculated by the normal calculate step.
 *
 * Unapprove is refused once the AGI is in flight (pending_signature) or filed
 * (submitted/accepted, exported, or the run stamped agi_submitted_at): the
 * period must then be redone via a correction AGI with the same
 * specifikationsnummer.
 * A paid or booked run is never unapproved: a paid run that nothing has
 * booked is first taken back to approved (unmark-paid below), a booked one is
 * corrected through the correction flow. Nor is one with a bank payment approved, at the bank or
 * executed (SALARY_RUN_IN_BANK_PAYMENT, refused by the database,
 * 20261027100000); the run's bank payment drafts are cancelled with it. On success it clears the approver, the AGI generation
 * stamp and the payment-file tracking, and deletes an AGI declaration that is
 * only generated, which now carries stale amounts (a correction run's is
 * kept: it is the period's row). It also clears the run's calculation: what
 * the run reads can have changed while it was approved, when a write to it
 * clears nothing (invalidate-calculation.ts), so the run is calculated again
 * before it can be approved again.
 *
 * Revert does the same with that declaration, since an AGI can be generated
 * from review: a draft holds none. Its figures are about to be recalculated,
 * and a draft is where the payment date moves (Godkänn's "move the date"
 * walks review -> draft -> new date -> review), which moves the run's payout
 * month: a declaration left behind kept the run's pay in a month the run is
 * no longer paid in, where it was answered as that month's declaration and
 * refused the month's own run AGI_PERIOD_CONFLICT. A declaration Skatteverket
 * has or is signing is left as it is.
 *
 * Only generated means: never filed, exported or signed, no underlag of its
 * period posted to Skatteverket, and no tax paid from it (isOnlyGenerated,
 * readAgiSubmissionUnderway). Every other declaration is kept. The dashboard
 * deletes on the member's session, where the database's delete policy allows
 * only such a declaration of the active company, to a member who writes there
 * (20261203162500_agi_declarations_delete_unfiled.sql); v1 and MCP delete on
 * the service role, held by the same checks here and in the delete itself.
 *
 * Unmark-paid has no machine door yet: the dashboard's run menu only. It is
 * the run page's way back from a paid run that nothing has booked, so the run
 * can be unapproved and changed without first booking wrong figures and then
 * correcting them (see unmarkSalaryRunPaid).
 *
 * A dry run reads and checks and answers what would change; it writes
 * nothing (it is also the MCP staging preview).
 */
import { dbError } from '@/lib/errors/db-error'
import { formatAgiPeriodCompact, formatAgiPeriodDashed } from '@/lib/deadlines/agi-reporting-period'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { eventBus } from '@/lib/events'
import { isSalaryInBankPaymentError, SALARY_BANK_PAYMENT_LIVE_STATUSES } from '@/lib/salary/payment/in-bank-payment'
import { claimSalaryRunBooking, releaseSalaryRunBooking } from '@/lib/salary/book-run'
import { clearsOpenRuns } from '@/lib/salary/open-run'
import { PAYSLIP_SEND_UNCONFIRMED, PAYSLIP_SENT_STATUSES } from '@/lib/salary/payslips/delivery-status'

/**
 * AGI declaration states that mean Skatteverket has, is about to have, or may
 * have it. `exported` is the old manual download, which nothing writes any
 * more: its file may have been uploaded by hand in Skatteverket's e-tjänst,
 * so it counts as filed, as the unfiled-AGI obligation counts it
 * (lib/modules/obligations.ts), and is never deleted.
 */
const AGI_FILED_STATUSES = ['pending_signature', 'exported', 'submitted', 'accepted']
/** The one AGI declaration state that is local only and goes stale on a step back. */
const AGI_UNFILED_STATUS = 'generated'

function isNoRowsError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'PGRST116'
}

// ---------------------------------------------------------------------------
// The run's AGI declaration on a step back
// ---------------------------------------------------------------------------

/** A declaration of the run, as a step back reads it. */
interface RunAgiDeclaration {
  id: string
  status: string
  period_year?: number | null
  period_month?: number | null
  salary_run_id?: string | null
  salary_run_ids?: string[] | null
  submitted_at?: string | null
  kvittensnummer?: string | null
  tax_payment_file_generated_at?: string | null
  tax_paid_at?: string | null
  tax_payment_journal_entry_id?: string | null
  /** The row's version: the delete lands only on the row as it was read. */
  updated_at?: string | null
}

/**
 * Only generated: no receipt on the row and no tax paid from it (a payment
 * file, a payment marked or a payment voucher). A declaration the tax was
 * paid from keeps the record of that payment, so it is never deleted: gone,
 * the month would read as unpaid and be paid again. The delete repeats these
 * filters, and the database's delete policy holds a member's session to them.
 */
function isOnlyGenerated(row: RunAgiDeclaration): boolean {
  return (
    row.status === AGI_UNFILED_STATUS &&
    !row.submitted_at &&
    !row.kvittensnummer &&
    !row.tax_payment_file_generated_at &&
    !row.tax_paid_at &&
    !row.tax_payment_journal_entry_id
  )
}

/**
 * Every declaration of the run, not .single(): nothing makes salary_run_id
 * unique there, and .single() answers both "none" and "more than one" with
 * the same error, so a run with two rows read as having none. A failed read
 * is an error for the caller to refuse on: whether the AGI is filed is then
 * unknown (accounted#58).
 * A month summed over several runs (SALARY_EXTRA_RUNS_COMPANY_IDS) is the
 * declaration of every run it lists, whichever run holds the row. Read so for
 * every company, not only while the switch is on: a month summed before it
 * was turned off still lists its runs, and one of them filed or in signing
 * there must still be seen as filed.
 */
async function readRunAgiDeclarations(
  supabase: OperationContext['supabase'],
  companyId: string,
  salaryRunId: string,
): Promise<{ ok: true; declarations: RunAgiDeclaration[] } | { ok: false; error: unknown }> {
  // A literal select, so the column guard can check it.
  const { data, error } = await supabase
    .from('agi_declarations')
    .select(
      'id, status, period_year, period_month, salary_run_id, salary_run_ids, submitted_at, kvittensnummer, tax_payment_file_generated_at, tax_paid_at, tax_payment_journal_entry_id, updated_at',
    )
    .eq('company_id', companyId)
    .or(`salary_run_id.eq.${salaryRunId},salary_run_ids.cs.{${salaryRunId}}`)
  if (error) return { ok: false, error }
  return { ok: true, declarations: (data ?? []) as RunAgiDeclaration[] }
}

/** What a step back does with the run's AGI declarations. */
interface AgiStepBack {
  /** A declaration Skatteverket has, or is about to have. */
  filed: RunAgiDeclaration | null
  /** The run's one generated but unfiled declaration: its figures go stale. */
  unfiled: RunAgiDeclaration | null
  /**
   * `unfiled` when it may be deleted: only generated (isOnlyGenerated), and
   * not a correction run's, which is the period's row and stays.
   */
  stale: RunAgiDeclaration | null
  /** The month's declaration of several runs: left covering no run, never deleted. */
  keepMonthDeclaration: boolean
}

function planAgiStepBack(declarations: RunAgiDeclaration[], salaryRunId: string, isCorrection: boolean): AgiStepBack {
  const filed = declarations.find((row) => AGI_FILED_STATUSES.includes(row.status)) ?? null
  // Only a run's one declaration is replaced as stale; with several, none is
  // deleted, as before.
  const agi = filed ?? (declarations.length === 1 ? declarations[0] : null)
  // A correction run's declaration is the period's one row, taken over from
  // the run it corrects (generate-declaration.ts): it carries the period's
  // tax payment tracking and stays. Its XML goes stale like any other, but the
  // cleared agi_generated_at makes the panel and the submit regenerate it.
  // So does a declaration the tax was paid from, whoever's it is.
  const unfiled = agi && agi.status === AGI_UNFILED_STATUS ? agi : null
  const stale = unfiled && !isCorrection && isOnlyGenerated(unfiled) ? unfiled : null
  // The month's declaration of several runs is not deleted with one of them:
  // it carries the month's tax payment tracking. It is left covering no run
  // instead (salary_run_ids empty): its totals still hold the recalled run's
  // pay, so it is neither paid nor answered as filed until the month is
  // generated again (agi-payable-declaration.ts, decideMonthAgiWrite). A
  // correction run's month declaration too: kept, as above, and left
  // covering no run like any other run's. One already left covering no run
  // stays too: the month's other run was recalled first, or this run's own
  // recall cleared it and then stopped before the status moved. Told by the
  // runs the row lists, not by the switch: a month summed before the switch
  // was turned off is a month's declaration still.
  const monthCovered = unfiled
    ? (unfiled.salary_run_ids ?? (unfiled.salary_run_id ? [unfiled.salary_run_id] : []))
    : []
  const listedRuns = unfiled?.salary_run_ids
  const coversNoRun = Array.isArray(listedRuns) && listedRuns.length === 0
  const keepMonthDeclaration = coversNoRun || monthCovered.some((id) => id !== salaryRunId)
  return { filed, unfiled, stale, keepMonthDeclaration }
}

/**
 * Before the status moves: the month's declaration of several runs is left
 * covering no run. The safe direction if the flip then fails (it only waits
 * to be generated again). `moved`: the clear matched no row, so the
 * declaration moved on since the read (to signing, say) and the run is not
 * stepped back.
 */
async function uncoverMonthDeclaration(
  ctx: OperationContext,
  declaration: RunAgiDeclaration,
): Promise<{ outcome: 'done' | 'moved' } | { outcome: 'failed'; error: unknown }> {
  const { data: uncovered, error } = await ctx.supabase
    .from('agi_declarations')
    .update({ salary_run_ids: [] })
    .eq('id', declaration.id)
    .eq('company_id', ctx.companyId)
    .eq('status', AGI_UNFILED_STATUS)
    .select('id')
  if (error) {
    ctx.log.error('month AGI declaration uncover failed', error as Error)
    return { outcome: 'failed', error }
  }
  return { outcome: !uncovered || uncovered.length === 0 ? 'moved' : 'done' }
}

/**
 * Whether the declaration's period may have its underlag with Skatteverket:
 * the Skatteverket extension's submission record for the period
 * (extension_data agi_submission_YYYYMM) exists. The submit chain writes it
 * as soon as the underlag is posted, keeps it through the signing link, and
 * it goes when the kvittens is recorded or the period is unlocked. The
 * declaration itself turns pending_signature only after the period is locked
 * for signing, so until then the record is the only sign that its XML is out
 * and may be signed. Any record counts, whatever its status: a refused or
 * still processing underlag can lie in Eget utrymme too.
 */
async function readAgiSubmissionUnderway(
  ctx: OperationContext,
  declaration: RunAgiDeclaration,
): Promise<{ ok: true; underway: boolean } | { ok: false; error: unknown }> {
  if (!declaration.period_year || !declaration.period_month) return { ok: true, underway: true }
  const period = { periodYear: declaration.period_year, periodMonth: declaration.period_month }
  const { data, error } = await ctx.supabase
    .from('extension_data')
    .select('key')
    .eq('company_id', ctx.companyId)
    .eq('extension_id', 'skatteverket')
    .in('key', [`agi_submission_${formatAgiPeriodCompact(period)}`, `agi_submission_${formatAgiPeriodDashed(period)}`])
  if (error) return { ok: false, error }
  return { ok: true, underway: (data ?? []).length > 0 }
}

/**
 * The declaration a step back would change (leave covering no run, or
 * delete), unless its period's underlag is with Skatteverket: then it is left
 * exactly as it is, as one in signing is, and the run still steps back. A
 * failed read is an error: the caller refuses and writes nothing, as for a
 * failed declaration read.
 */
async function agiDeclarationToChange(
  ctx: OperationContext,
  planned: RunAgiDeclaration | null,
): Promise<{ ok: true; declaration: RunAgiDeclaration | null } | { ok: false; error: unknown }> {
  if (!planned) return { ok: true, declaration: null }
  const read = await readAgiSubmissionUnderway(ctx, planned)
  if (!read.ok) {
    ctx.log.error('salary run step back: AGI submission record read failed', read.error as Error)
    return read
  }
  return { ok: true, declaration: read.underway ? null : planned }
}

/**
 * After the status moves: the stale declaration is deleted so its XML can't
 * be exported. Deliberately after the status flip: the reverse order could
 * destroy the declaration and then fail the transition, leaving the run at
 * its old status with its AGI gone. If this delete misses instead,
 * agi_generated_at is already null and regeneration on the forward path
 * upserts over the orphaned row. It lands only on the row as it was read
 * (updated_at): a generation that rewrote it or added a run to it, a submit
 * that moved it to signing, a payment marked on it, all since the read, keep
 * it. The filters repeat isOnlyGenerated too, which the database's delete
 * policy asks of a member's session, with no submission record for its
 * period, in the same statement. A rejected declaration is kept: it
 * documents the rejection. Answers the id deleted, or null; a refused
 * delete is an error for error tracking, since the step back has already
 * happened.
 */
async function deleteStaleAgiDeclaration(
  ctx: OperationContext,
  declaration: RunAgiDeclaration,
): Promise<string | null> {
  if (!declaration.updated_at) return null
  const { data: deletedRows, error } = await ctx.supabase
    .from('agi_declarations')
    .delete()
    .eq('id', declaration.id)
    .eq('company_id', ctx.companyId)
    .eq('updated_at', declaration.updated_at)
    .eq('status', AGI_UNFILED_STATUS)
    .is('submitted_at', null)
    .is('kvittensnummer', null)
    .is('tax_payment_file_generated_at', null)
    .is('tax_paid_at', null)
    .is('tax_payment_journal_entry_id', null)
    .select('id')
  if (error) {
    ctx.log.error('stale AGI declaration delete failed after the step back', {
      agiDeclarationId: declaration.id,
      error: error.message,
    })
  }
  return deletedRows?.length ? declaration.id : null
}

// ---------------------------------------------------------------------------
// review -> draft
// ---------------------------------------------------------------------------

export interface RevertedSalaryRun {
  /** The updated salary_runs row (the dashboard merges it into its state). */
  run: Record<string, unknown>
  /** The generated-but-unfiled AGI declaration removed as stale, if any. */
  deletedAgiDeclarationId: string | null
}

export async function revertSalaryRunToDraft(
  ctx: OperationContext,
  salaryRunId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<RevertedSalaryRun>> {
  const { supabase, companyId, log } = ctx

  const { data: existing, error: existingError } = await supabase
    .from('salary_runs')
    .select('id, status, is_correction, agi_submitted_at')
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (existingError) return { ok: false, code: 'UNKNOWN_ERROR', error: dbError(existingError, 'Salary run') }
  if (!existing) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  const runRow = existing as { status: string; is_correction?: boolean | null; agi_submitted_at?: string | null }
  if (runRow.status !== 'review') {
    return { ok: false, code: 'SALARY_RUN_REVERT_NOT_REVIEW', details: { current_status: runRow.status } }
  }

  // The AGI generated from review (see the module comment). A failed read
  // refuses: a declaration that cannot be read cannot be told filed or not.
  const read = await readRunAgiDeclarations(supabase, companyId, salaryRunId)
  if (!read.ok) {
    log.error('salary run revert: AGI declaration read failed', read.error as Error)
    return { ok: false, code: 'UNKNOWN_ERROR', error: read.error }
  }
  const agi = planAgiStepBack(read.declarations, salaryRunId, Boolean(runRow.is_correction))
  // What Skatteverket has, or is signing, stays exactly as it is.
  const agiFiled = Boolean(runRow.agi_submitted_at) || agi.filed !== null
  const change = await agiDeclarationToChange(
    ctx,
    agiFiled ? null : agi.keepMonthDeclaration ? agi.unfiled : agi.stale,
  )
  if (!change.ok) return { ok: false, code: 'UNKNOWN_ERROR', error: change.error }
  const uncover = agi.keepMonthDeclaration ? change.declaration : null
  const remove = agi.keepMonthDeclaration ? null : change.declaration

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        salary_run_id: salaryRunId,
        would_change_status_from: 'review',
        would_change_status_to: 'draft',
        would_delete_agi_declaration_id: remove?.id ?? null,
        note: remove
          ? 'The calculated amounts stay until the run is recalculated; nothing is booked. The AGI generated from them and not filed is deleted: the recalculation replaces its figures.'
          : 'The calculated amounts stay until the run is recalculated; nothing is booked or deleted.',
      },
    }
  }

  if (uncover) {
    const uncovered = await uncoverMonthDeclaration(ctx, uncover)
    if (uncovered.outcome === 'failed') return { ok: false, code: 'UNKNOWN_ERROR', error: uncovered.error }
    if (uncovered.outcome === 'moved') {
      return { ok: false, code: 'SALARY_RUN_STATUS_CHANGED', details: { expected_status: 'review' } }
    }
  }

  const { data: run, error } = await supabase
    .from('salary_runs')
    .update(agiFiled ? { status: 'draft' } : { status: 'draft', agi_generated_at: null })
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .eq('status', 'review')
    .select()
    .single()

  if (error || !run) {
    // Zero rows: the run moved on between the read and the update.
    if (!error || isNoRowsError(error)) {
      return { ok: false, code: 'SALARY_RUN_STATUS_CHANGED', details: { expected_status: 'review' } }
    }
    return { ok: false, code: 'UNKNOWN_ERROR', error }
  }

  const deletedAgiDeclarationId = remove ? await deleteStaleAgiDeclaration(ctx, remove) : null

  return { ok: true, data: { run: run as Record<string, unknown>, deletedAgiDeclarationId } }
}

// ---------------------------------------------------------------------------
// approved -> review
// ---------------------------------------------------------------------------

export interface UnapprovedSalaryRun {
  /** The updated salary_runs row (the dashboard merges it into its state). */
  run: Record<string, unknown>
  /** The generated-but-unfiled AGI declaration removed as stale, if any. */
  deletedAgiDeclarationId: string | null
}

export async function unapproveSalaryRun(
  ctx: OperationContext,
  salaryRunId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<UnapprovedSalaryRun>> {
  const { supabase, companyId, userId, log } = ctx

  const { data: run, error: runError } = await supabase
    .from('salary_runs')
    .select('id, status, is_correction, agi_submitted_at, agi_generated_at, payment_file_format, payment_file_generated_at')
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (runError && runError.code !== '22P02') {
    log.error('salary run unapprove: run read failed', dbError(runError, 'Salary run'))
    // Nothing is written yet: at approval the proposal stays pending.
    return { ok: false, code: 'SALARY_RUN_UNAPPROVE_FAILED', returnToPending: true }
  }
  if (!run) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  const runRow = run as {
    status: string
    is_correction?: boolean | null
    agi_submitted_at: string | null
    agi_generated_at: string | null
    payment_file_format: string | null
    payment_file_generated_at: string | null
  }

  if (runRow.status !== 'approved') {
    return { ok: false, code: 'SALARY_RUN_UNAPPROVE_NOT_APPROVED', details: { current_status: runRow.status } }
  }

  // A failed read refuses: whether the AGI is filed is unknown, and recalling
  // a filed run is what this check exists to stop (accounted#58).
  const read = await readRunAgiDeclarations(supabase, companyId, salaryRunId)
  if (!read.ok) {
    log.error('salary run unapprove: AGI declaration read failed', read.error as Error)
    return { ok: false, code: 'SALARY_RUN_UNAPPROVE_FAILED' }
  }
  const declarations = read.declarations
  const { filed: filedAgi, unfiled: unfiledAgi, stale: staleAgi, keepMonthDeclaration } = planAgiStepBack(
    declarations,
    salaryRunId,
    Boolean(runRow.is_correction),
  )

  if (runRow.agi_submitted_at || filedAgi) {
    return {
      ok: false,
      code: 'SALARY_RUN_UNAPPROVE_AGI_FILED',
      details: { agi_status: (filedAgi ?? declarations[0])?.status ?? null, agi_submitted_at: runRow.agi_submitted_at },
    }
  }

  // Read before the dry run too, so the preview names only a delete that
  // would happen; a failed read refuses here as well.
  const change = await agiDeclarationToChange(ctx, keepMonthDeclaration ? unfiledAgi : staleAgi)
  if (!change.ok) return { ok: false, code: 'SALARY_RUN_UNAPPROVE_FAILED' }
  const uncoverAgi = keepMonthDeclaration ? change.declaration : null
  const removeAgi = keepMonthDeclaration ? null : change.declaration

  if (options.dryRun) {
    // Payslips already emailed are not recalled by this; the approver should
    // know they exist. A read only, and only here: the commit path below
    // keeps the dashboard's query sequence.
    const { count: payslipsSent, error: payslipsSentError } = await supabase
      .from('salary_payslip_deliveries')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', companyId)
      .eq('salary_run_id', salaryRunId)
      .in('status', [...PAYSLIP_SENT_STATUSES])
    // An unread count is not zero: the approver would recall the approval
    // without the warning that employees already hold payslip links.
    if (payslipsSentError) {
      log.error('salary run unapprove: payslip delivery read failed', dbError(payslipsSentError, 'Payslip deliveries'))
      return { ok: false, code: 'SALARY_RUN_UNAPPROVE_FAILED' }
    }
    // None known to be sent: one may still have arrived, its email having got
    // no clear answer (isUnconfirmedPayslipDelivery).
    let mayHaveArrived = false
    if (!payslipsSent) {
      const { count: unconfirmed, error: unconfirmedError } = await supabase
        .from('salary_payslip_deliveries')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .eq('salary_run_id', salaryRunId)
        .eq('status', 'failed')
        .eq('error_message', PAYSLIP_SEND_UNCONFIRMED)
      if (unconfirmedError) {
        log.error('salary run unapprove: unconfirmed payslip read failed', dbError(unconfirmedError, 'Payslip deliveries'))
        return { ok: false, code: 'SALARY_RUN_UNAPPROVE_FAILED' }
      }
      mayHaveArrived = (unconfirmed ?? 0) > 0
    }
    return {
      ok: true,
      dryRun: true,
      preview: {
        salary_run_id: salaryRunId,
        would_change_status_from: 'approved',
        would_change_status_to: 'review',
        would_clear: ['approved_by', 'approved_at', 'agi_generated_at', 'payment_file_format', 'payment_file_generated_at', 'calculation_breakdown'],
        would_delete_agi_declaration_id: removeAgi?.id ?? null,
        payment_file_generated_at: runRow.payment_file_generated_at,
        payslips_already_sent: payslipsSent ?? 0,
        warnings: [
          ...(runRow.payment_file_generated_at
            ? ['A payment file was generated for this run. Confirm it was not sent to the bank before recalling the approval.']
            : []),
          ...((payslipsSent ?? 0) > 0
            ? ['Payslips were already emailed; employees keep the links until payslips are sent again.']
            : []),
          ...(mayHaveArrived
            ? ['A payslip email got no clear answer from the mail provider: the employee may already have the link.']
            : []),
        ],
      },
    }
  }

  // The month's declaration of several runs is left covering no run before
  // the status moves (uncoverMonthDeclaration); a failed clear stops the
  // recall, and so does a declaration that moved on since the read.
  if (uncoverAgi) {
    const uncovered = await uncoverMonthDeclaration(ctx, uncoverAgi)
    if (uncovered.outcome === 'failed') return { ok: false, code: 'SALARY_RUN_UNAPPROVE_FAILED' }
    if (uncovered.outcome === 'moved') {
      return { ok: false, code: 'SALARY_RUN_STATUS_CHANGED', details: { expected_status: 'approved' } }
    }
  }

  // Clear payment-file tracking too: a previously generated file would show
  // as current after re-approval even though the amounts may change. Whether
  // the file already reached the bank is outside the app's knowledge: the UI
  // makes the user confirm that before calling this.
  const recall = supabase
    .from('salary_runs')
    .update({
      status: 'review',
      approved_by: null,
      approved_at: null,
      agi_generated_at: null,
      payment_file_format: null,
      payment_file_generated_at: null,
    })
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .eq('status', 'approved')
    // TOCTOU guard: AGI submission is allowed from `approved` (also out of
    // band via MCP / the public API), so a filing may have landed since the
    // read above. Re-assert it hasn't inside the update filter.
    .is('agi_submitted_at', null)
    .select()
    .single()
  // The statement that opens the run again clears its calculation, for every
  // employee: a write to what the run reads cleared nothing while it was
  // approved, so nothing says that the figures are those of today's inputs.
  const { data: updatedRun, error } = await clearsOpenRuns(recall)

  if (error || !updatedRun) {
    // Zero rows matched (PGRST116): the run moved on concurrently (marked
    // paid, or the AGI was filed) between the read and this update. Not a
    // server fault; the caller should reload and retry.
    if (isNoRowsError(error)) {
      return { ok: false, code: 'SALARY_RUN_STATUS_CHANGED', details: { expected_status: 'approved' } }
    }
    // A bank payment of the run is approved, at the bank or executed
    // (salary_run_recall_guard_bank_payments, 20261027100000): it was made
    // from the amounts the recall would recompute.
    if (isSalaryInBankPaymentError(error)) {
      return { ok: false, code: 'SALARY_RUN_IN_BANK_PAYMENT' }
    }
    log.error('salary run unapprove update failed', error as Error)
    return { ok: false, code: 'SALARY_RUN_UNAPPROVE_FAILED' }
  }

  // A generated-but-unfiled AGI now carries stale amounts: deleted after the
  // status flip (deleteStaleAgiDeclaration).
  const deletedAgiDeclarationId = removeAgi ? await deleteStaleAgiDeclaration(ctx, removeAgi) : null

  await eventBus.emit({
    type: 'salary_run.approval_reverted',
    payload: {
      salaryRunId,
      revertedBy: userId,
      deletedAgiDeclarationId,
      userId,
      companyId,
    },
  })

  return { ok: true, data: { run: updatedRun as Record<string, unknown>, deletedAgiDeclarationId } }
}

// ---------------------------------------------------------------------------
// paid -> approved
// ---------------------------------------------------------------------------

export interface UnmarkedPaidSalaryRun {
  /** The updated salary_runs row (the dashboard merges it into its state). */
  run: Record<string, unknown>
}

/**
 * Take back "Markera som betald": a paid run that nothing has booked goes back
 * to approved, where Ångra godkännande and the rest of the way back are open
 * again. Marking paid only records a status and paid_at (lib/salary/mark-paid.ts);
 * it posts nothing and pays nothing, so undoing it changes nothing in the
 * ledger, the AGI or the bank. Who did it, and when the run had been marked
 * paid, goes to the event log (salary_run.paid_mark_reverted): the cleared
 * paid_at is otherwise gone.
 *
 * Refused, with nothing written:
 *   - a run that is not paid (SALARY_RUN_UNMARK_PAID_NOT_PAID);
 *   - a run whose AGI Skatteverket has, or is signing
 *     (SALARY_RUN_UNMARK_PAID_AGI_FILED): the next step back, unapprove,
 *     refuses it, so the run could only be booked and corrected anyway;
 *   - a run with a verifikat of its own posted (or reversed), or a booking in
 *     flight (SALARY_RUN_UNMARK_PAID_BOOKED): an interrupted booking leaves a
 *     run paid with posted vouchers, which the next booking adopts only when
 *     they match it exactly (createSalaryRunEntries). Changed figures would
 *     leave them orphaned and the salary booked twice; such a run is booked
 *     and corrected instead. The same ledger test as restoreWalkedRun in
 *     lib/salary/book-run.ts, the one other step from paid back to approved;
 *   - a run with a bank payment approved, at the bank or executed
 *     (SALARY_RUN_UNMARK_PAID_BANK_PAYMENT): the salary is being paid, or was
 *     paid, through the bank, which is what paid then says
 *     (salary_run_paid_by_bank, 20261027213117).
 *
 * The run is held with the booking claim (claim_salary_run_booking) from
 * before the ledger is read until the status moves: only the claim's holder
 * posts a salary voucher, so no booking can post between the read and the
 * update, and the update lands only with this call's token. A refusal hands
 * the claim back. A claim left by a booking that died is taken over after 15
 * minutes, as a booking takes it over, and whatever that booking posted is
 * then seen in the ledger.
 */
export async function unmarkSalaryRunPaid(
  ctx: OperationContext,
  salaryRunId: string,
): Promise<OperationOutcome<UnmarkedPaidSalaryRun>> {
  const { supabase, companyId, userId, log } = ctx

  const { data: existing, error: existingError } = await supabase
    .from('salary_runs')
    .select('id, status, is_correction, agi_submitted_at, paid_at, salary_entry_id, avgifter_entry_id, vacation_entry_id, pension_entry_id')
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (existingError) return { ok: false, code: 'UNKNOWN_ERROR', error: dbError(existingError, 'Salary run') }
  if (!existing) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  const runRow = existing as {
    status: string
    is_correction?: boolean | null
    agi_submitted_at: string | null
    paid_at: string | null
    salary_entry_id: string | null
    avgifter_entry_id: string | null
    vacation_entry_id: string | null
    pension_entry_id: string | null
  }
  if (runRow.status !== 'paid') {
    return { ok: false, code: 'SALARY_RUN_UNMARK_PAID_NOT_PAID', details: { current_status: runRow.status } }
  }
  if (runRow.salary_entry_id || runRow.avgifter_entry_id || runRow.vacation_entry_id || runRow.pension_entry_id) {
    return { ok: false, code: 'SALARY_RUN_UNMARK_PAID_BOOKED', details: { reason: 'vouchers_posted' } }
  }

  // A failed read refuses: whether the AGI is filed is then unknown.
  const read = await readRunAgiDeclarations(supabase, companyId, salaryRunId)
  if (!read.ok) {
    log.error('salary run unmark paid: AGI declaration read failed', read.error as Error)
    return { ok: false, code: 'UNKNOWN_ERROR', error: read.error }
  }
  const filedAgi = planAgiStepBack(read.declarations, salaryRunId, Boolean(runRow.is_correction)).filed
  if (runRow.agi_submitted_at || filedAgi) {
    return {
      ok: false,
      code: 'SALARY_RUN_UNMARK_PAID_AGI_FILED',
      details: { agi_status: filedAgi?.status ?? null, agi_submitted_at: runRow.agi_submitted_at },
    }
  }

  const claim = await claimSalaryRunBooking(supabase, companyId, salaryRunId)
  if (!claim.ok) {
    if (claim.reason === 'in_progress') {
      return { ok: false, code: 'SALARY_RUN_UNMARK_PAID_BOOKED', details: { reason: 'booking_in_progress' } }
    }
    if (claim.reason === 'not_paid') {
      return { ok: false, code: 'SALARY_RUN_STATUS_CHANGED', details: { expected_status: 'paid' } }
    }
    log.error('salary run unmark paid: claim failed', claim.dbError as Error)
    return { ok: false, code: 'UNKNOWN_ERROR', error: claim.dbError }
  }
  const refuse = async (
    outcome: Extract<OperationOutcome<UnmarkedPaidSalaryRun>, { ok: false }>,
  ): Promise<OperationOutcome<UnmarkedPaidSalaryRun>> => {
    await releaseSalaryRunBooking(supabase, companyId, salaryRunId, claim.claimId, log)
    return outcome
  }

  // A failed read refuses: a voucher that cannot be seen cannot be ruled out.
  const { data: posted, error: postedError } = await supabase
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('source_type', 'salary_payment')
    .eq('source_id', salaryRunId)
    .in('status', ['posted', 'reversed'])
    .limit(1)
  if (postedError) {
    log.error('salary run unmark paid: ledger read failed', postedError as Error)
    return refuse({ ok: false, code: 'UNKNOWN_ERROR', error: postedError })
  }
  if ((posted ?? []).length > 0) {
    return refuse({ ok: false, code: 'SALARY_RUN_UNMARK_PAID_BOOKED', details: { reason: 'vouchers_posted' } })
  }

  const { data: live, error: liveError } = await supabase
    .from('payment_orders')
    .select('id')
    .eq('company_id', companyId)
    .eq('salary_run_id', salaryRunId)
    .eq('purpose', 'salary')
    .in('status', [...SALARY_BANK_PAYMENT_LIVE_STATUSES])
    .limit(1)
  if (liveError) {
    log.error('salary run unmark paid: bank payment read failed', liveError as Error)
    return refuse({ ok: false, code: 'UNKNOWN_ERROR', error: liveError })
  }
  if ((live ?? []).length > 0) {
    return refuse({ ok: false, code: 'SALARY_RUN_UNMARK_PAID_BANK_PAYMENT' })
  }

  const { data: run, error } = await supabase
    .from('salary_runs')
    .update({ status: 'approved', paid_at: null, booking_claim_id: null, booking_claimed_at: null })
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .eq('status', 'paid')
    .eq('booking_claim_id', claim.claimId)
    // The claim does not hold an AGI filing, so one may have landed since the
    // read above: re-assert it has not, as unapprove does.
    .is('agi_submitted_at', null)
    .select()
    .single()

  if (error || !run) {
    // Zero rows: the claim was taken over or the run moved on since the claim.
    if (!error || isNoRowsError(error)) {
      return refuse({ ok: false, code: 'SALARY_RUN_STATUS_CHANGED', details: { expected_status: 'paid' } })
    }
    log.error('salary run unmark paid: update failed', error as Error)
    return refuse({ ok: false, code: 'UNKNOWN_ERROR', error })
  }

  await eventBus.emit({
    type: 'salary_run.paid_mark_reverted',
    payload: { salaryRunId, revertedBy: userId, markedPaidAt: runRow.paid_at, userId, companyId },
  })

  return { ok: true, data: { run: run as Record<string, unknown> } }
}
