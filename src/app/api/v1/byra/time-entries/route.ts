/**
 * GET and POST /api/v1/byra/time-entries: the hours an accounting firm's team
 * works, as Tid in the app shows them.
 *
 * Company-less, like /byra/tasks: the register is the firm's, the key's user
 * is who the call is for, and a key limited to some companies reaches the
 * hours of those clients only. The rules live in lib/byra/time.
 */
import { z } from 'zod'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { v1ValidationError } from '@/lib/api/v1/errors'
import { PaginationQueryShape, parsePaginationParams, parseUpdatedSince, UpdatedSinceQueryShape } from '@/lib/api/v1/pagination'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { paginated } from '@/lib/api/v1/response'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { agentListTimeEntries, agentWriteTimeEntries } from '@/lib/byra/time/agent'
import { TimeEntriesWriteSchema, TimeListFilterSchema } from '@/lib/byra/time/schemas'
import { v1TimeCaller, v1TimeResponse } from '@/lib/byra/time/v1'
import { TimeEntryWire } from '@/lib/byra/time/wire'

const EXAMPLE_ENTRY = {
  time_entry_id: '3c1f6f0a-8a55-4a0e-9d2b-6f3f0f7c1a10',
  user_id: '0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f',
  user_name: 'Sara Lind',
  kind: 'client',
  company_id: '8fd5b1f4-0000-4000-8000-000000000001',
  client_name: 'Acme AB',
  activity: 'Löpande bokföring',
  date: '2026-12-16',
  hours: 1.5,
  billable_hours: 1.5,
  note: 'Leverantörsfakturor och bank',
  source: 'api',
  external_reference: 'planner-8841',
  created_at: '2026-12-16T14:02:11.000Z',
  updated_at: '2026-12-16T14:02:11.000Z',
}
const META = { request_id: 'req_…', api_version: '2026-05-12' }

registerEndpoint({
  operation: 'byra-time.list',
  method: 'GET',
  path: '/api/v1/byra/time-entries',
  summary: "The hours an accounting firm's team has worked.",
  description:
    "Time entries of the byrå team the key's user is in, newest first: who, which day, on which client or on what, hours worked and hours to bill. A member sees their own hours. An owner or admin sees the team's client hours too, never another person's internal hours or absence (GET /byra/time-weeks gives those as a week's sum). Pass updated_since to follow changes.",
  useWhen: "Building a client's invoice basis, a report of the firm's hours or a sync to another system.",
  doNotUseFor: "Hours per person and week (GET /byra/time-weeks), or a company's own payroll absence (the salary endpoints).",
  pitfalls: [
    "A key user in no byrå team gets 404. A key limited to some companies sees the hours of those clients only.",
    'Deleted hours are gone from the list: updated_since shows changes, not removals.',
    'client_name is the name the client had when the hours were written; match on company_id.',
  ],
  example: { response: { data: [EXAMPLE_ENTRY], meta: META } },
  scope: 'time:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: TimeListFilterSchema.extend({ ...PaginationQueryShape, ...UpdatedSinceQueryShape }) },
  response: { success: dataEnvelope(z.array(TimeEntryWire)) },
})

export const GET = withApiV1('byra-time.list', async (request, ctx) => {
  const url = new URL(request.url)
  const parsed = TimeListFilterSchema.safeParse({
    from: url.searchParams.get('from') ?? undefined,
    to: url.searchParams.get('to') ?? undefined,
    company_id: url.searchParams.get('company_id') ?? undefined,
    user_id: url.searchParams.get('user_id') ?? undefined,
    kind: url.searchParams.get('kind') ?? undefined,
  })
  if (!parsed.success) return v1ValidationError(ctx, parsed.error)
  const updatedSince = parseUpdatedSince(url)
  if (!updatedSince.ok) return v1ValidationError(ctx, updatedSince.error)
  const { limit, cursor } = parsePaginationParams(url)
  const result = await agentListTimeEntries(
    v1TimeCaller(ctx),
    { ...parsed.data, updated_since: updatedSince.value, cursor, limit },
  )
  return v1TimeResponse(result, ctx, (data) => paginated(data.entries, { requestId: ctx.requestId, nextCursor: data.nextCursor }))
})

registerEndpoint({
  operation: 'byra-time.write',
  method: 'POST',
  path: '/api/v1/byra/time-entries',
  summary: "Write hours to an accounting firm's time register.",
  description:
    "Adds up to 500 time entries, all or none, to the byrå team the key's user is in. Each carries your own external_reference: one the firm already has updates that entry, so a call sent again never adds hours twice. Client hours name a company_id, or a client_name for a customer that is not in Accounted; internal hours and absence name neither. An owner's or admin's key may write for others in the team (user_id), which is how hours are imported from another system.",
  useWhen: 'Logging time from a planner, a timer or a chat, or moving earlier hours in from another time system.',
  doNotUseFor: "An employee's sick leave or vacation on a payslip (the salary endpoints): nothing here reaches payroll or the books.",
  pitfalls: [
    'external_reference is required on every entry and is what makes a retry safe, so Idempotency-Key is not read here. Use the id the row has in your system.',
    'An existing reference is replaced whole: a field left out is emptied, not kept. Change one field with PATCH /byra/time-entries/{id}.',
    'A locked week answers 409 CONFLICT with details.reason week_locked and writes nothing of the call; entries sent again unchanged pass.',
    'hours takes at most two decimals: send 1.33 for 1 h 20 min, not 1.3333.',
    'billable_hours left out is the worked hours for a client. Send 0 for work that is not billed.',
  ],
  example: {
    request: { entries: [{ external_reference: 'planner-8841', company_id: EXAMPLE_ENTRY.company_id, activity: 'Löpande bokföring', date: '2026-12-16', hours: 1.5, note: 'Leverantörsfakturor och bank' }] },
    response: { data: { entries: [EXAMPLE_ENTRY] }, meta: META },
  },
  scope: 'time:write',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: TimeEntriesWriteSchema },
  response: {
    success: dataEnvelope(z.object({ entries: z.array(TimeEntryWire).describe('In the order they were sent.') })),
    errorCodes: ['VALIDATION_ERROR', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT'],
  },
})

export const POST = withApiV1('byra-time.write', async (request, ctx) => {
  const raw = await readV1JsonBody(request, ctx)
  if (!raw.ok) return raw.response
  const parsed = TimeEntriesWriteSchema.safeParse(raw.body)
  if (!parsed.success) return v1ValidationError(ctx, parsed.error)
  const result = await agentWriteTimeEntries(
    v1TimeCaller(ctx),
    parsed.data.entries,
  )
  return v1TimeResponse(result, ctx)
})
