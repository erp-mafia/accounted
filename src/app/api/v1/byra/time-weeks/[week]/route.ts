/** PUT /api/v1/byra/time-weeks/{week}: lock a person's week in the firm's time register, or open it again. */
import { z } from 'zod'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { v1ValidationError } from '@/lib/api/v1/errors'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { agentLockTimeWeek } from '@/lib/byra/time/agent'
import { TimeWeekLockSchema } from '@/lib/byra/time/schemas'
import { TimeWeekLockWire } from '@/lib/byra/time/wire'
import { v1TimeCaller, v1TimeResponse } from '@/lib/byra/time/v1'
import { saneIsoDateSchema } from '@/lib/invariants/zod'

registerEndpoint({
  operation: 'byra-time.lock-week',
  method: 'PUT',
  path: '/api/v1/byra/time-weeks/:week',
  summary: "Lock a person's week, or open it again.",
  description:
    "Any day of the week names it, YYYY-MM-DD. While a week is locked the person's hours of that week take no change on any door. A member locks and opens their own weeks; an owner or admin anyone's in the team.",
  useWhen: 'A week is complete and its hours should stay as they are, for example before invoicing.',
  doNotUseFor: "A company's bookkeeping periods (the fiscal period endpoints).",
  pitfalls: ['Locking a locked week, or opening an open one, changes nothing.', 'A key limited to some companies gets 403 FORBIDDEN: a lock covers all hours of the week.'],
  example: {
    request: { locked: true },
    response: {
      data: { user_id: '0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f', week_start: '2026-12-14', locked_at: '2026-12-18T15:40:02.000Z' },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'time:write',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: TimeWeekLockSchema },
  response: {
    success: dataEnvelope(TimeWeekLockWire),
    errorCodes: ['VALIDATION_ERROR', 'FORBIDDEN', 'NOT_FOUND'],
  },
})

export const PUT = withApiV1<{ params: Promise<{ week: string }> }>('byra-time.lock-week', async (request, ctx, { params }) => {
  const day = z.object({ week: saneIsoDateSchema }).safeParse(await params)
  if (!day.success) return v1ValidationError(ctx, day.error)
  const raw = await readV1JsonBody(request, ctx)
  if (!raw.ok) return raw.response
  const parsed = TimeWeekLockSchema.safeParse(raw.body)
  if (!parsed.success) return v1ValidationError(ctx, parsed.error)
  const result = await agentLockTimeWeek(
    v1TimeCaller(ctx),
    { day: day.data.week, userId: parsed.data.user_id, locked: parsed.data.locked },
  )
  return v1TimeResponse(result, ctx)
})
