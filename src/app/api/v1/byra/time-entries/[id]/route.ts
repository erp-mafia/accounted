/**
 * PATCH and DELETE /api/v1/byra/time-entries/{id}: change or remove one time
 * entry of the firm's register (see ../route.ts).
 */
import { z } from 'zod'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { agentDeleteTimeEntry, agentUpdateTimeEntry } from '@/lib/byra/time/agent'
import { TimeEntryUpdateSchema } from '@/lib/byra/time/schemas'
import { v1TimeCaller, v1TimeResponse } from '@/lib/byra/time/v1'
import { TimeEntryWire } from '@/lib/byra/time/wire'
import { isUuid } from '@/lib/invariants/uuid'

type Params = { params: Promise<{ id: string }> }

const ENTRY_ID = '3c1f6f0a-8a55-4a0e-9d2b-6f3f0f7c1a10'
const META = { request_id: 'req_…', api_version: '2026-05-12' }
const LOCKED = 'A locked week answers 409 CONFLICT with details.reason week_locked: open it first with PUT /byra/time-weeks/{week}.'
const WHOSE = "404 for an entry the key's user may not change: another person's, unless the user is an owner or admin and it is client hours."

registerEndpoint({
  operation: 'byra-time.update',
  method: 'PATCH',
  path: '/api/v1/byra/time-entries/:id',
  summary: 'Change a time entry.',
  description:
    "Changes the fields sent and keeps the rest. Hours to bill follow the worked hours while the two are the same; once set apart they stay as they are. The person never changes: delete the entry and write it for the other.",
  useWhen: 'Correcting the hours, the client, the day or the note of one entry.',
  doNotUseFor: 'Syncing many rows from another system: POST /byra/time-entries updates them by external_reference.',
  pitfalls: [WHOSE, LOCKED, 'Send null for activity or note to empty it.'],
  example: {
    request: { hours: 2 },
    response: {
      data: {
        time_entry_id: ENTRY_ID,
        user_id: '0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f',
        user_name: 'Sara Lind',
        kind: 'client',
        company_id: '8fd5b1f4-0000-4000-8000-000000000001',
        client_name: 'Acme AB',
        activity: 'Löpande bokföring',
        date: '2026-12-16',
        hours: 2,
        billable_hours: 2,
        note: null,
        source: 'app',
        external_reference: null,
        created_at: '2026-12-16T14:02:11.000Z',
        updated_at: '2026-12-16T15:10:40.000Z',
      },
      meta: META,
    },
  },
  scope: 'time:write',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: TimeEntryUpdateSchema },
  response: { success: dataEnvelope(TimeEntryWire), errorCodes: ['VALIDATION_ERROR', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT'] },
})

export const PATCH = withApiV1<Params>('byra-time.update', async (request, ctx, { params }) => {
  const { id } = await params
  if (!isUuid(id)) return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  const raw = await readV1JsonBody(request, ctx)
  if (!raw.ok) return raw.response
  const parsed = TimeEntryUpdateSchema.safeParse(raw.body)
  if (!parsed.success) return v1ValidationError(ctx, parsed.error)
  const result = await agentUpdateTimeEntry(
    v1TimeCaller(ctx),
    id,
    parsed.data,
  )
  return v1TimeResponse(result, ctx)
})

registerEndpoint({
  operation: 'byra-time.delete',
  method: 'DELETE',
  path: '/api/v1/byra/time-entries/:id',
  summary: 'Remove a time entry.',
  description: "Removes the entry from the firm's register for good. Nothing in the books or payroll changes.",
  useWhen: 'Hours were written by mistake or for the wrong person.',
  doNotUseFor: 'Work that is done but not billed: set billable_hours to 0 with PATCH, so the firm still sees what the client costs.',
  pitfalls: [WHOSE, LOCKED],
  example: { response: { data: { time_entry_id: ENTRY_ID, deleted: true }, meta: META } },
  scope: 'time:write',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: true,
  response: { success: dataEnvelope(z.object({ time_entry_id: z.string().uuid(), deleted: z.literal(true) })), errorCodes: ['FORBIDDEN', 'NOT_FOUND', 'CONFLICT'] },
})

export const DELETE = withApiV1<Params>('byra-time.delete', async (_request, ctx, { params }) => {
  const { id } = await params
  if (!isUuid(id)) return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  const result = await agentDeleteTimeEntry(
    v1TimeCaller(ctx),
    id,
  )
  return v1TimeResponse(result, ctx)
})
