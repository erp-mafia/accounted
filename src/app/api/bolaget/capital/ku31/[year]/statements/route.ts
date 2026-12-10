import { withRouteContext } from '@/lib/api/with-route-context'
import { fileResponse } from '@/lib/api/file-response'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { bolagetGateResponse, operationContext } from '@/lib/bolaget/session'
import { generateKu31Statements } from '@/lib/bolaget/capital/ku31'
import { renderKuStatementsPdf } from '@/lib/bolaget/capital/ku-statements-pdf'
import { isFiscalYear } from '@/lib/invariants/fiscal-year'

/**
 * GET /api/bolaget/capital/ku31/{year}/statements: one page per KU31
 * recipient with what the kontrolluppgift states for them, as a PDF to hand
 * or send on. SFL 34 kap. 3 §: the one who files a kontrolluppgift informs
 * the person it concerns of its uppgifter by 31 January. Masked identities
 * only; refused, with the blockers, until the KU31 file can be made.
 */
export const GET = withRouteContext<{ params: Promise<{ year: string }> }>(
  'bolaget.ku31_statements',
  async (_request, ctx, { params }) => {
    const gate = await bolagetGateResponse(ctx)
    if (gate) return gate
    const raw = (await params).year
    const year = isFiscalYear(raw) ? Number(raw) : NaN
    if (!(year >= 2000 && year <= 2099)) return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId })
    const outcome = await generateKu31Statements(operationContext(ctx), year)
    if (!outcome.ok) return sessionFailureResponse(outcome, ctx.log, ctx.requestId)
    if (outcome.dryRun) return errorResponseFromCode('UNKNOWN_ERROR', ctx.log, { requestId: ctx.requestId })
    const pdf = await renderKuStatementsPdf(outcome.data)
    return fileResponse(new Uint8Array(pdf), {
      filename: `KU31-information_${year}.pdf`,
      contentType: 'application/pdf',
      cacheControl: 'private, no-store',
    })
  },
  { requireWrite: true },
)
