/** The v1 door of the byrå's time register: who calls, and how a result is answered. */
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { v1ErrorResponseFromCode } from '@/lib/api/v1/errors'
import { ok } from '@/lib/api/v1/response'
import type { ApiV1Context } from '@/lib/api/v1/with-api-v1'
import type { TimeCaller } from './agent'
import type { TimeResult } from './write'

export const v1TimeCaller = (ctx: ApiV1Context): TimeCaller => ({
  service: ctx.supabase,
  userId: ctx.userId,
  source: 'api',
  restrictTo: ctx.allowedCompanyIds,
  readOnly: ctx.readOnlyCompanyIds,
  dryRun: ctx.dryRun,
})

/** The refusal in the error envelope, a dry run's preview, or the data (`answer` shapes a list's). */
export async function v1TimeResponse<T>(result: TimeResult<T>, ctx: ApiV1Context, answer?: (data: T) => Response): Promise<Response> {
  if (!result.ok) {
    return v1ErrorResponseFromCode(result.code, ctx.log, {
      requestId: ctx.requestId,
      messageSv: result.messageSv,
      messageEn: result.messageEn,
      details: result.details,
    })
  }
  if (ctx.dryRun) return dryRunPreview(result.data, { requestId: ctx.requestId, log: ctx.log })
  return answer ? answer(result.data) : ok(result.data, { requestId: ctx.requestId })
}
