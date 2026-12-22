import { NextResponse } from 'next/server'
import { z } from 'zod'
import { privateNoStore } from '@/lib/api/private-no-store'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getActor } from '@/lib/bookkeeping/actor-context'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import type { PeppolDeliverySummary } from '@/lib/invoices/peppol-delivery'
import { peppolSendFailureMessageEn, peppolSendFailureMessageSv, sendInvoiceViaPeppol } from '@/lib/invoices/peppol-send-service'
import { createServiceClient } from '@/lib/supabase/server'

// The connector transport waits up to 25 s for the lookup and 50 s for the
// submit (lib/invoices/transports/connector.ts), so the send gets 90 s.
export const maxDuration = 90

const paramsSchema = z.object({ id: z.uuid() })

/**
 * Optional body. review_shown false: sent from the invoice list, which shows
 * no booking, so a draft's booking a booking review rule matches is refused,
 * not stamped as reviewed (as POST /api/invoices/[id]/send). draft_only true:
 * the list planned to issue a draft, so one issued meanwhile elsewhere answers
 * INVOICE_ALREADY_SENT instead of going out a second time. dry_run true: the
 * send dialog's check as it opens, every gate up to the built BIS document
 * (the same refusals a send answers) as reads only: nothing numbered, staged,
 * issued or sent, no network call.
 */
const bodySchema = z.object({
  review_shown: z.boolean().optional(),
  draft_only: z.boolean().optional(),
  dry_run: z.boolean().optional(),
})

function summaryPayload(delivery: PeppolDeliverySummary) {
  return {
    id: delivery.id,
    idempotency_key: delivery.idempotency_key,
    recipient_scheme: delivery.recipient_scheme,
    recipient_identifier: delivery.recipient_identifier,
    xml_sha256: delivery.xml_sha256,
    provider: delivery.provider,
    provider_submission_id: delivery.provider_submission_id,
    status: delivery.status,
    status_at: delivery.status_at,
    status_detail: delivery.status_detail,
    submitted_at: delivery.submitted_at,
    terminal_at: delivery.terminal_at,
  }
}

/**
 * POST /api/invoices/[id]/peppol/send. The gates, the lifecycle events and
 * the issuance of a draft live in lib/invoices/peppol-send-service.ts, shared
 * with the v1 operation invoices.send-peppol and gnubok_send_invoice_peppol.
 * The response shapes are the ones the invoice page has always read.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'invoice.peppol.send',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const parsedParams = paramsSchema.safeParse(await params)
    if (!parsedParams.success) {
      return privateNoStore(errorResponseFromCode('VALIDATION_ERROR', log, {
        requestId,
        details: { fields: parsedParams.error.flatten().fieldErrors },
      }))
    }

    const bodyText = await request.text()
    let rawBody: unknown = {}
    if (bodyText) {
      try {
        rawBody = JSON.parse(bodyText)
      } catch {
        rawBody = null
      }
    }
    const parsedBody = bodySchema.safeParse(rawBody)
    if (!parsedBody.success) {
      return privateNoStore(errorResponseFromCode('VALIDATION_ERROR', log, { requestId, details: { field: 'body' } }))
    }

    const send = () =>
      sendInvoiceViaPeppol(
        { supabase, companyId, userId: user.id, log },
        parsedParams.data.id,
        {
          service: createServiceClient(),
          stageAsSession: true,
          draftOnly: parsedBody.data.draft_only === true,
          dryRun: parsedBody.data.dry_run === true,
        },
      )
    const actor = getActor()
    const outcome =
      parsedBody.data.review_shown === false && actor
        ? await runWithActor({ ...actor, withoutReview: true }, send)
        : await send()
    if (!outcome.ok) {
      if (outcome.error) return privateNoStore(errorResponse(outcome.error, log, { requestId }))
      const messageSv = peppolSendFailureMessageSv(outcome)
      const messageEn = peppolSendFailureMessageEn(outcome)
      return privateNoStore(errorResponseFromCode(outcome.code, log, {
        requestId,
        details: outcome.details,
        ...(messageSv ? { messageSv } : {}),
        ...(messageEn ? { messageEn } : {}),
      }))
    }
    if (outcome.dryRun) return privateNoStore(NextResponse.json({ data: outcome.preview }))

    const result = outcome.data
    if (result.already_submitted) {
      return privateNoStore(NextResponse.json({
        data: {
          delivery: summaryPayload(result.delivery),
          network_submitted: true,
          already_submitted: true,
          invoice_status: result.invoice_status,
        },
      }))
    }
    return privateNoStore(NextResponse.json({
      data: {
        delivery: summaryPayload(result.delivery),
        network_submitted: true,
        already_submitted: false,
        recipient: result.recipient,
        invoice_status: result.invoice_status,
        journal_entry_id: result.journal_entry_id,
        issuance: result.issuance,
      },
    }, { status: 201 }))
  },
  { requireWrite: true },
)
