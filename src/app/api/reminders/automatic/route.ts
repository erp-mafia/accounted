import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { AUTOMATIC_REMINDER_SCOPES, loadAutomaticReminderState, setAutomaticReminders } from '@/lib/reminders/automatic'
import { createServiceClient } from '@/lib/supabase/server'

const BodySchema = z.object({ scope: z.enum(AUTOMATIC_REMINDER_SCOPES) })

/**
 * GET /api/reminders/automatic: how far the active company's reminders send
 * themselves (off, the first one, all), and whether all may be offered (three
 * clean batches in a row).
 */
export const GET = withRouteContext('reminders.automatic_state', async (_request, { companyId }) => {
  return NextResponse.json({ data: await loadAutomaticReminderState(createServiceClient(), companyId) })
})

/**
 * POST /api/reminders/automatic: let the first reminder, or every level, go
 * out without approval when its bank check passed, or go back to approving
 * every batch. Both need reminders on, and every level the last three
 * batches approved without changes (lib/reminders/automatic.ts); turning it
 * off always works. Owner or administrator only, like approving a batch: the
 * columns are written with the service role (guard_reminders_automatic keeps
 * members' own writes off them).
 */
export const POST = withRouteContext(
  'reminders.automatic',
  async (request, { companyId, user, log, requestId }) => {
    const body = await validateBody(request, BodySchema, { log, operation: 'reminders.automatic' })
    if (!body.success) return body.response
    const outcome = await setAutomaticReminders(createServiceClient(), {
      companyId,
      scope: body.data.scope,
      userId: user.id,
      now: new Date(),
    })
    if (!outcome.ok) return errorResponseFromCode(outcome.code, log, { requestId })
    log.info('automatic reminders changed', { scope: body.data.scope })
    return NextResponse.json({ data: outcome.state })
  },
  { requireAdmin: true },
)
