import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { sessionFailureResponse } from '@/lib/operations/session'
import { completeDeadline } from '@/lib/operations/deadlines'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { todayIsoStockholm } from '@/lib/dates/iso'

// Strict: `is_completed` must be a genuine boolean or absent. The hand-rolled
// parser this replaces silently degraded { is_completed: "false" } (a string)
// to a toggle: the exact hazard the explicit-state contract was built to
// remove, since a truthy-string undo could re-complete the row it meant to
// un-tick. Wrong types are a 400 now, never a guess.
const CompleteDeadlineSchema = z
  .object({
    is_completed: z.boolean().optional(),
    // The day the work was done, when the caller knows it: the day
    // Skatteverket booked the declaration on the skattekonto.
    done_on: saneIsoDateSchema.refine((day) => day <= todayIsoStockholm(), 'Datumet kan inte ligga i framtiden.').optional(),
    // Set the tick again, with done_on, on a deadline already ticked off.
    replace: z.literal(true).optional(),
  })
  .strict()
  .refine((body) => body.done_on === undefined || body.is_completed === true, {
    path: ['done_on'],
    message: 'done_on hör till is_completed: true.',
  })
  .refine((body) => body.replace === undefined || body.done_on !== undefined, {
    path: ['replace'],
    message: 'replace hör till done_on.',
  })

/**
 * POST /api/deadlines/[id]/complete
 * Set the completion status of a deadline.
 *
 * The body is optional. When it carries a boolean `is_completed` the route sets
 * exactly that state; a caller that sends no body (or `{}`) keeps the original
 * toggle behaviour. `done_on` (YYYY-MM-DD, with is_completed true) dates the
 * tick; without it the tick is dated now. `replace` (true, with done_on) sets
 * the tick again on a deadline already ticked off. A body that IS present but
 * malformed (wrong type, unknown keys, broken JSON) is rejected with 400
 * instead of being reinterpreted.
 *
 * Honouring an explicit state is what makes the "Ångra" affordance an undo
 * rather than a second toggle: the click has to be idempotent, because the row
 * can already have been un-ticked in another tab or by an MCP agent between the
 * toast appearing and the click landing, and a blind toggle would then
 * re-complete a Skatteverket deadline the user was trying to put back on the
 * list. It also makes the caller's own confirmation truthful: the client picks
 * its toast from the state it asked for, so the server must not silently
 * persist the opposite. An explicit state the deadline already has writes
 * nothing (unless `replace` asks for it), so completed_at keeps the moment it was first ticked off.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'deadline.toggle_complete',
  async (request, ctx, { params }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx

    // Absent/empty body = toggle (the pre-explicit-state ergonomics); anything
    // else must validate. The raw text is read first because validateBody
    // treats an empty body as invalid JSON, which would 400 the plain toggle.
    const raw = (await request.text()).trim()
    let requestedState: boolean | null = null
    let doneOn: string | undefined
    let replace: boolean | undefined
    if (raw !== '') {
      const validation = await validateBody(
        new Request(request.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: raw,
        }),
        CompleteDeadlineSchema,
      )
      if (!validation.success) return validation.response
      requestedState = validation.data.is_completed ?? null
      doneOn = validation.data.done_on
      replace = validation.data.replace
    }

    // The rule (which deadline, which state, what is written, and that a
    // moms deadline is ticked off only once its period has ended) is
    // completeDeadline, shared with gnubok_complete_deadline.
    const outcome = await completeDeadline(
      { supabase, companyId },
      { deadlineId: id, isCompleted: requestedState ?? undefined, doneOn, replace },
      { dryRun: false },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data.deadline })
  },
  { requireWrite: true },
)
