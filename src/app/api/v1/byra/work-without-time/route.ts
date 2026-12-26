/**
 * GET /api/v1/byra/work-without-time: the days the key's user worked at a
 * client and has no hours on it in the firm's time register (see
 * ../time-entries/route.ts).
 */
import { z } from 'zod'
import { v1ValidationError } from '@/lib/api/v1/errors'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { agentListWorkWithoutTime } from '@/lib/byra/time/agent'
import { WorkedRangeSchema } from '@/lib/byra/time/schemas'
import { v1TimeCaller, v1TimeResponse } from '@/lib/byra/time/v1'
import { WorkedDayWire } from '@/lib/byra/time/wire'

registerEndpoint({
  operation: 'byra-time.work-without-time',
  method: 'GET',
  path: '/api/v1/byra/work-without-time',
  summary: "Days the key's user worked at a client without logging hours.",
  description:
    "One row per client and day where the books name the key's user and the time register has no hours of theirs on that client: how many verifikat they booked by hand, accounts they signed off and supplier invoices they approved, and whether they worked on payroll, VAT or year-end. Only ever the key's own user, whatever their role in the firm. A day in a locked week is left out.",
  useWhen: 'Helping a person fill in their week: ask how long each day took, then POST /byra/time-entries.',
  doNotUseFor: "Hours already logged (GET /byra/time-entries), or what a colleague did: it is not shown to anyone else.",
  pitfalls: [
    'No hours are given. The time between first_at and last_at is not the time worked: ask the person.',
    'Work outside Accounted (calls, mail, meetings) leaves no trace here, and neither does what an agent or a scheduled run booked.',
    'Any hours on the client that day take the row away, whatever the activity.',
    'from and to may cover at most 31 days.',
  ],
  example: {
    response: {
      data: {
        days: [
          {
            company_id: '8fd5b1f4-3f0a-4e7b-9c5d-1a2b3c4d5e6f',
            client_name: 'Björk Bygg AB',
            date: '2026-12-17',
            first_at: '2026-12-17T09:40:12.000Z',
            last_at: '2026-12-17T10:35:48.000Z',
            work: [
              { kind: 'payroll', count: null },
              { kind: 'vouchers', count: 9 },
            ],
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
  request: { query: WorkedRangeSchema },
  response: { success: dataEnvelope(z.object({ days: z.array(WorkedDayWire) })) },
})

export const GET = withApiV1('byra-time.work-without-time', async (request, ctx) => {
  const url = new URL(request.url)
  const parsed = WorkedRangeSchema.safeParse({ from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined })
  if (!parsed.success) return v1ValidationError(ctx, parsed.error)
  return v1TimeResponse(await agentListWorkWithoutTime(v1TimeCaller(ctx), parsed.data), ctx)
})
