import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { sandboxBlockedResponse } from '@/lib/sandbox/guard'
import { sessionFailureResponse } from '@/lib/operations/session'
import { sendInvoicePaymentConfirmation } from '@/lib/invoices/payment-confirmation-send'

/**
 * POST /api/invoices/[id]/send-payment-confirmation (#1693)
 *
 * Emails the customer a betalningsbekräftelse: the paid re-render of the
 * faktura attached to a short confirmation mail, with none of the invoice
 * send's side effects. The rules live in lib/invoices/payment-confirmation-send.ts,
 * which the v1 operation invoices.send-payment-confirmation calls too. The
 * sandbox refusal keeps the page's own envelope; the month's free emails
 * (lib/usage/free-email.ts) answer as freeEmailLimitResponse does.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'invoice.send_payment_confirmation',
  async (_request, { user, supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params

    const outcome = await sendInvoicePaymentConfirmation(
      { supabase, companyId, userId: user.id, log },
      id,
      { dryRun: false, senderEmail: user.email },
    )
    if (!outcome.ok) {
      if (outcome.code === 'INVOICE_PAYMENT_CONFIRMATION_SANDBOX') return sandboxBlockedResponse()
      return sessionFailureResponse(outcome, log.child({ invoiceId: id }), requestId)
    }
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })

    const sent = outcome.data
    return NextResponse.json(
      {
        success: true,
        message: `Betalningsbekräftelsen har skickats till ${sent.sent_to}`,
        messageId: sent.message_id ?? undefined,
        recipient_counts: sent.recipient_counts,
      },
      { headers: { 'Cache-Control': 'private, no-store' } },
    )
  },
  { requireWrite: true },
)
