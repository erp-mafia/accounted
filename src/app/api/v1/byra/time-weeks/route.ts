/**
 * GET /api/v1/byra/time-weeks: hours per person and week of the firm's time
 * register (see ../time-entries/route.ts), and which weeks are locked.
 */
import { z } from 'zod'
import { v1ValidationError } from '@/lib/api/v1/errors'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { agentListTimeWeeks } from '@/lib/byra/time/agent'
import { TimeWeeksRangeSchema } from '@/lib/byra/time/schemas'
import { v1TimeCaller, v1TimeResponse } from '@/lib/byra/time/v1'
import { TimeWeekWire } from '@/lib/byra/time/wire'

registerEndpoint({
  operation: 'byra-time.weeks',
  method: 'GET',
  path: '/api/v1/byra/time-weeks',
  summary: 'Hours per person and week in the firm, and which weeks are locked.',
  description:
    "One row per person and week with hours or a lock: worked (client and internal), billable, internal and absence. An owner or admin gets the whole team, a member themselves. The range is widened to whole weeks. The billable share of a week is billable_hours / worked_hours: absence is not work and is left out.",
  useWhen: 'Seeing who has logged their week, how much of it is billable, or that every week of a month is locked before invoicing.',
  doNotUseFor: 'What the hours were spent on (GET /byra/time-entries).',
  pitfalls: [
    "A person without hours or a lock in a week has no row for it.",
    'A key limited to some companies gets 403 FORBIDDEN: the sums count all hours.',
    'from and to may be at most 380 days apart.',
  ],
  example: {
    response: {
      data: {
        weeks: [
          {
            user_id: '0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f',
            user_name: 'Sara Lind',
            week_start: '2026-12-14',
            worked_hours: 37,
            billable_hours: 31,
            internal_hours: 6,
            absence_hours: 3,
            locked_at: '2026-12-18T15:40:02.000Z',
          },
        ],
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'time:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: TimeWeeksRangeSchema },
  response: { success: dataEnvelope(z.object({ weeks: z.array(TimeWeekWire) })) },
})

export const GET = withApiV1('byra-time.weeks', async (request, ctx) => {
  const url = new URL(request.url)
  const parsed = TimeWeeksRangeSchema.safeParse({ from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined })
  if (!parsed.success) return v1ValidationError(ctx, parsed.error)
  const result = await agentListTimeWeeks(v1TimeCaller(ctx), parsed.data)
  return v1TimeResponse(result, ctx)
})
