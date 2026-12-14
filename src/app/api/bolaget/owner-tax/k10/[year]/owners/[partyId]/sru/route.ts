import { withRouteContext } from '@/lib/api/with-route-context'
import { fileResponse } from '@/lib/api/file-response'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { bolagetGateResponse, operationContext } from '@/lib/bolaget/session'
import { generateK10SruFile } from '@/lib/bolaget/owner-tax/k10-sru'
import { isUuid } from '@/lib/invariants/uuid'
import { parseIncomeYear } from '../../../../../year'

/**
 * GET /api/bolaget/owner-tax/k10/{year}/owners/{partyId}/sru: one
 * delägare's K10 as SRU files (INFO.SRU and BLANKETTER.SRU, ISO 8859-1,
 * zipped), for import in Skatteverket's e-tjänst Inkomstdeklaration 1 or
 * for Filöverföring. An owner or administrator only: the file carries the
 * owner's full personnummer, read and decrypted here. No API key or agent
 * door. Waits on what the PDF waits on, and needs a blankett edition for
 * the year, the owner's personnummer and the company's org number.
 */
export const GET = withRouteContext<{ params: Promise<{ year: string; partyId: string }> }>(
  'bolaget.k10_sru',
  async (_request, ctx, { params }) => {
    const gate = await bolagetGateResponse(ctx)
    if (gate) return gate
    const { year: rawYear, partyId } = await params
    const year = parseIncomeYear(rawYear)
    if (year === null || !isUuid(partyId)) return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId })
    const outcome = await generateK10SruFile(operationContext(ctx), year, partyId)
    if (!outcome.ok) return sessionFailureResponse(outcome, ctx.log, ctx.requestId)
    if (outcome.dryRun) return errorResponseFromCode('UNKNOWN_ERROR', ctx.log, { requestId: ctx.requestId })
    return fileResponse(new Uint8Array(outcome.data.zip), { filename: outcome.data.filename, contentType: 'application/zip', cacheControl: 'private, no-store' })
  },
)
