/**
 * Adding a deadline by hand. One rule for every door: Ny deadline in the
 * dashboard (POST /api/deadlines) and the operation deadlines.create
 * (lib/operations/deadlines.ts), which gnubok_create_deadline is generated
 * from.
 *
 * The rule:
 *   - a deadline added by hand is the company's own reminder (source
 *     'user'): the generator and the nightly repair never touch it, and
 *     removing it deletes it (lib/deadlines/removal.ts);
 *   - deadline_type defaults to 'other' and priority to 'normal', as the
 *     form's defaults do;
 *   - a customer it names must be one of the company's: a service-role door
 *     has no RLS to refuse another company's id;
 *   - no verifikat, period or filing is touched, and nothing is sent.
 *
 * A dry run checks and answers what would be added; it writes nothing (it is
 * also the MCP staging preview).
 */
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { Deadline, DeadlinePriority, DeadlineType } from '@/types'

type Ctx = Pick<OperationContext, 'supabase' | 'companyId' | 'userId'>

export interface NewDeadline {
  title: string
  due_date: string
  due_time?: string | null
  deadline_type?: DeadlineType | null
  priority?: DeadlinePriority | null
  customer_id?: string | null
  notes?: string | null
}

/**
 * The refusal when a deadline names a customer that is not one of the
 * company's; null when it is, or when it names none. Shared with the edit
 * (PUT /api/deadlines/:id).
 */
export async function deadlineCustomerRefusal(
  ctx: Pick<OperationContext, 'supabase' | 'companyId'>,
  customerId: string | null | undefined,
): Promise<Extract<OperationOutcome<never>, { ok: false }> | null> {
  if (!customerId) return null
  const { data: customer, error } = await ctx.supabase
    .from('customers')
    .select('id')
    .eq('id', customerId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) return { ok: false, code: 'UNKNOWN_ERROR', error }
  if (!customer) return { ok: false, code: 'CUSTOMER_NOT_FOUND', details: { customer_id: customerId } }
  return null
}

/** The row the dashboard reads back: the deadline with its customer's name. */

export async function createDeadline(
  ctx: Ctx,
  input: NewDeadline,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<Deadline>> {
  const { supabase, companyId, userId } = ctx
  const row = {
    title: input.title,
    due_date: input.due_date,
    due_time: input.due_time || null,
    deadline_type: input.deadline_type || 'other',
    priority: input.priority || 'normal',
    customer_id: input.customer_id || null,
    notes: input.notes || null,
    source: 'user' as const,
  }

  const refusal = await deadlineCustomerRefusal(ctx, row.customer_id)
  if (refusal) return refusal

  if (dryRun) {
    const { source: _source, ...preview } = row
    return { ok: true, dryRun: true, preview }
  }

  const { data, error } = await supabase
    .from('deadlines')
    .insert({
      title: row.title,
      due_date: row.due_date,
      due_time: row.due_time,
      deadline_type: row.deadline_type,
      priority: row.priority,
      customer_id: row.customer_id,
      notes: row.notes,
      source: row.source,
      user_id: userId,
      company_id: companyId,
    })
    .select('*, customer:customers(id, name)')
    .single()
  if (error || !data) return { ok: false, code: 'UNKNOWN_ERROR', error }
  return { ok: true, data: data as Deadline }
}
