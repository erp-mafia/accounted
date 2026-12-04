/**
 * GET /api/v1/companies/{companyId}/supplier-invoices/self-billing-drafts/{id}/pdf
 *
 * The self-billing draft (#4105) as its document would print if it were
 * issued now, stamped UTKAST, with "Tilldelas vid utfärdande" where the
 * number goes, as `application/pdf`. Nothing is drawn, posted or archived.
 *
 * Read-only: no Idempotency-Key, no dry-run, scope `suppliers:read`.
 */

import { z } from 'zod'
import { registerEndpoint } from '@/lib/api/v1/registry'
import { pdfDownloadSpec } from '@/lib/api/v1/pdf-download'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode } from '@/lib/api/v1/errors'
import { fileResponse } from '@/lib/api/file-response'
import { renderSelfBillingDraftPdf } from '@/lib/supplier-invoices/self-billing/drafts'

registerEndpoint({
  operation: 'supplier-invoices.self-billing-drafts.pdf',
  method: 'GET',
  path: '/api/v1/companies/:companyId/supplier-invoices/self-billing-drafts/:id/pdf',
  summary: 'Download the preview of a self-billing draft (stamped UTKAST).',
  description:
    'Returns the draft as application/pdf: the självfaktura as it would print if it were issued now, with the parties as they are today, stamped UTKAST and with "Tilldelas vid utfärdande" where the number from the self-billing series will go.',
  useWhen: 'A person reviews a self-billing draft before it is issued.',
  doNotUseFor:
    'The document of an issued self-billing invoice: GET /supplier-invoices/{id}/self-billing-pdf.',
  pitfalls: [
    'The registration is checked as it would be on issue: a draft that could not be issued now (a locked period, a supplier card missing its address or VAT number) answers that refusal instead of a document.',
  ],
  ...pdfDownloadSpec('suppliers:read'),
})

export const GET = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'supplier-invoices.self-billing-drafts.pdf',
  async (_request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Self-billing draft id must be a UUID.' },
      })
    }

    let outcome: Awaited<ReturnType<typeof renderSelfBillingDraftPdf>>
    try {
      outcome = await renderSelfBillingDraftPdf(
        { supabase: ctx.supabase, companyId: ctx.companyId!, userId: ctx.userId, log: ctx.log },
        idParse.data,
      )
    } catch (err) {
      ctx.log.error('supplier-invoices.self-billing-drafts.pdf: render failed', err as Error, { draftId: idParse.data })
      return v1ErrorResponseFromCode('SI_SELF_BILL_DOCUMENT_UNAVAILABLE', ctx.log, { requestId: ctx.requestId })
    }
    if (!outcome.ok) {
      if (outcome.error) return v1ErrorResponse(outcome.error, ctx.log, { requestId: ctx.requestId })
      return v1ErrorResponseFromCode(outcome.code, ctx.log, { requestId: ctx.requestId, details: outcome.details })
    }

    return fileResponse(new Uint8Array(outcome.buffer), {
      filename: outcome.filename,
      contentType: 'application/pdf',
      cacheControl: 'private, no-store',
      headers: { 'Content-Length': String(outcome.buffer.length), 'X-Request-Id': ctx.requestId },
    })
  },
)
