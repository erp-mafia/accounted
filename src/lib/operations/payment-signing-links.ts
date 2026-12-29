/**
 * The payment signing link through the machine doors: an agent or an API
 * client that prepared bank payments, and had a person approve them, asks
 * someone without an Accounted login (the company's firmatecknare) to sign
 * the basket with BankID. The rules live in
 * lib/payments/orders/signing-links.ts; the dashboard's
 * POST /api/payments/signing-links calls the same function.
 *
 * Agents prepare and request; a person still signs: the link opens a page
 * where the firmatecknare's own BankID, at their own bank, is the signature.
 * The MCP tool stages (pending type request_payment_signature): the URL is a
 * credential, minted at approval only, and the approval answers it.
 *
 * An open link can be cancelled through the same doors, so a signer who lost
 * the mail gets a new link without anyone opening Accounted: cancel, then
 * create again. The dashboard's DELETE /api/payments/signing-links/:id calls
 * the same function.
 */
import { z } from 'zod'
import {
  cancelPaymentSigningLink,
  issuePaymentSigningLink,
  PAYMENT_SIGNING_LINK_TTL_HOURS,
  previewPaymentSigningLink,
  SIGNING_LINK_NOTE_MAX,
} from '@/lib/payments/orders/signing-links'
import { defineOperation } from './types'
import { stagedTitle } from '@/lib/pending-operations/staged-title'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

export const paymentSigningLinksCreate = defineOperation({
  id: 'payment-signing-links.create',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Ask someone without an Accounted login to sign approved bank payments with BankID: a signing link.',
    description:
      `Creates a link, valid ${PAYMENT_SIGNING_LINK_TTL_HOURS} hours, to a page at /betala/<token> where the company's firmatecknare sees the ` +
      'basket (payee, amount, date and reference per payment, the account paying, who asked, the note) and signs it with BankID ' +
      'at their bank, without logging in to Accounted. The orders must be approved, from one account and in one currency; if any ' +
      'of them leaves approved before the signing (cancelled, signed or un-approved elsewhere) the page says so and signs nothing. ' +
      'The link can instead ask for the second signature: every order of one signing the bank holds for another signatory ' +
      '(awaiting_second_signer) at a bank that takes that signature through the API (SEB); the page signs as that signatory. ' +
      'The link is consumed when the signing finalises. With recipient_email it is mailed (template payment_signing_request); the ' +
      'url is answered either way. Owners and admins, or the person who prepared every order. Dry-runnable: ?dry_run=true answers ' +
      'the basket and mints nothing.',
    useWhen:
      'A byrå or an agent prepared supplier payments and a person approved them, but the client\'s firmatecknare signs at the bank.',
    doNotUseFor: 'Signing in person (the Betalningar page), approving drafts (POST /payment-orders/approve) or payment files.',
    pitfalls: [
      'The url carries the credential: hand it to the signer only, once, and do not store it.',
      'PAYMENT_ORDERS_WRONG_STATUS: an order is not approved (details.orders); approve it first. For the second signature, name every order of the signing that waits (details.missing), and ask again later while the bank has not answered about one of them (details.bank_confirming).',
      'PAYMENT_SECOND_SIGNATURE_IN_ONLINE_BANK: the bank takes the second signature in its online bank; nothing to sign on a page.',
      'PAYMENT_SIGNING_NOT_REPEATABLE: a person let go of another payment of that signing without the bank confirming it, and the second signature would sign it too. Nobody signs these, not in the online bank either: a person cancels them, and they are prepared again.',
      'PAYMENT_NOT_FOUND_AT_BANK: the bank does not find one of the payments that wait for the second signature. It is given in the online bank, and a person answers about the payment in Accounted (Betalningar, Hantera).',
      'PAYMENT_SIGNING_LINK_ALREADY_OPEN: another open link covers an order (details.signing_link_ids); cancel it first (POST /payments/signing-links/{id}/cancel).',
      'PAYMENT_ORDERS_MIXED_ACCOUNTS / PAYMENT_ORDERS_MIXED_CURRENCY: one link is one signing, from one account in one currency.',
      'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED: the payments in details.payment_order_ids leave from an account Nordea takes no bankgiro or plusgiro payment from; cancel them and prepare them again from details.suggested_cash_account_id.',
      'PAYMENT_DATE_TOO_FAR_AHEAD: the payments in details.payment_order_ids are to be paid more than twelve months ahead, which the bank refuses. They stay approved; make the link when their day is nearer.',
    ],
    example: {
      request: { payment_order_ids: ['7c2e…'], recipient_email: 'anna@example.se', note: 'Leverantörsbetalningar för oktober.' },
      response: {
        data: {
          signing_link_id: '5d1a…',
          url: 'https://app.accounted.se/betala/…',
          expires_at: '2026-10-17T09:00:00.000Z',
          email_sent: true,
          order_count: 1,
          total_amount: 737.5,
          currency: 'SEK',
        },
        meta: META,
      },
    },
  },
  input: z.object({
    payment_order_ids: z
      .array(z.string().uuid())
      .min(1)
      .max(100)
      .describe('Approved payment orders (payment_order_id), 1-100, from one account in one currency; or every order of one signing waiting for a second signatory.'),
    recipient_email: z.string().email().max(254).nullish().describe('Mail the link to the signer; omit to only get the url.'),
    note: z.string().max(SIGNING_LINK_NOTE_MAX).nullish().describe('A message to the signer, shown on the page and in the mail.'),
  }),
  output: z.object({
    signing_link_id: z.string().uuid(),
    url: z.string().describe('The signing page; the credential itself. Hand it to the signer only.'),
    expires_at: z.string(),
    email_sent: z.boolean(),
    order_count: z.number().int(),
    total_amount: z.number(),
    currency: z.string(),
  }),
  errorCodes: [
    'PAYMENTS_UNAVAILABLE',
    'PAYMENT_ORDERS_EMPTY_SELECTION',
    'PAYMENT_ORDER_NOT_FOUND',
    'PAYMENT_ORDERS_WRONG_STATUS',
    'PAYMENT_SECOND_SIGNATURE_IN_ONLINE_BANK',
    'PAYMENT_SIGNING_NOT_REPEATABLE',
    'PAYMENT_NOT_FOUND_AT_BANK',
    'PAYMENT_ORDERS_MIXED_ACCOUNTS',
    'PAYMENT_ORDERS_MIXED_CURRENCY',
    'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED',
    'PAYMENT_DATE_TOO_FAR_AHEAD',
    'PAYMENT_SIGNING_LINK_ALREADY_OPEN',
    'FORBIDDEN',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/payments/signing-links' },
  mcp: {
    name: 'gnubok_request_payment_signature',
    title: 'Request Payment Signature',
    description:
      `Stage a signing link for approved bank payments: a ${PAYMENT_SIGNING_LINK_TTL_HOURS}-hour /betala page where the firmatecknare signs the ` +
      'basket with BankID without an Accounted login, optionally mailed. The approval answers data.url. Agents request; a person signs.',
    visibility: 'search',
    keywords: ['be någon annan signera', 'signeringslänk', 'firmatecknare signera', 'skicka betalningar för signering', 'bankid betalning', 'signera betalningar', 'länk betalning'],
    stage: {
      pendingType: 'request_payment_signature',
      title: (input) => {
        const count = Array.isArray(input.payment_order_ids) ? input.payment_order_ids.length : 0
        const recipient = typeof input.recipient_email === 'string' && input.recipient_email.trim() ? ` (${input.recipient_email.trim()})` : ''
        return count === 1
          ? stagedTitle('request_payment_signature_one')`Be någon annan signera: ${count} bankbetalning${recipient}`
          : stagedTitle('request_payment_signature')`Be någon annan signera: ${count} bankbetalningar${recipient}`
      },
      extras: () => ({
        next: {
          description:
            `After approval the answer's data.url is the signing link, valid ${PAYMENT_SIGNING_LINK_TTL_HOURS} hours: hand it to the signer only. ` +
            'When a person approves in Accounted instead, read result_data.url from gnubok_list_pending_operations.',
          tool: 'gnubok_approve_pending_operation',
        },
      }),
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const link = { orderIds: input.payment_order_ids, recipientEmail: input.recipient_email ?? null, note: input.note ?? null }
    // A dry run (the MCP staging preview, ?dry_run=true) runs every rule the
    // mint runs and mints nothing: the URL is the credential.
    if (dryRun) return previewPaymentSigningLink(ctx, link)
    return issuePaymentSigningLink(ctx, link)
  },
})

export const paymentSigningLinksCancel = defineOperation({
  id: 'payment-signing-links.cancel',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Cancel an open payment signing link: it stops working, and its payments can go in a new link.',
    description:
      'The link opens nothing any more. The payments are not touched: approved ones stay approved, to be signed in Accounted or put in a ' +
      'new link (POST /payments/signing-links). The person who made the link, an owner or an admin. Cancelling twice answers the same. ' +
      'Dry-runnable: ?dry_run=true answers what the link covers and its state, and cancels nothing.',
    useWhen: 'The signer lost the mail with the link or it went to the wrong address, and a new link must be made for the same payments.',
    doNotUseFor: 'Stopping a payment (POST /payment-orders/{id}/cancel).',
    pitfalls: [
      'The id is signing_link_id from the answer that made the link, or details.signing_link_ids of PAYMENT_SIGNING_LINK_ALREADY_OPEN.',
      'PAYMENT_SIGNING_LINK_NOT_OPEN: the payments were already signed through the link.',
      'cancelled does not mean unsigned: when the signer approved in the BankID app and never came back to the page, the link is still open and is cancelled like any other. Read the payments (GET /payment-orders/{id}) before paying one another way.',
      'The link belongs to the person who made it. When an agent asked for it, that is whoever approved the proposal.',
      'A BankID signing already started from the link is not stopped at the bank. state in_signing on a dry run says that one was: a new link for its payments is then refused with PAYMENT_ORDERS_WRONG_STATUS until they are approved again. When the bank never says how the signing ended, they are signed again or cancelled in Accounted; the link, if kept, can resume the signing.',
      'A link for the second signature says second_signature, whether or not a BankID was started. Its payments can go in a new link either way.',
    ],
    example: { response: { data: { signing_link_id: '5d1a…', cancelled: true }, meta: META } },
  },
  input: z.object({ signing_link_id: z.string().uuid().describe('The signing link (signing_link_id).') }),
  output: z.object({ signing_link_id: z.string().uuid(), cancelled: z.literal(true) }),
  errorCodes: ['PAYMENT_SIGNING_LINK_NOT_FOUND', 'PAYMENT_SIGNING_LINK_NOT_OPEN', 'FORBIDDEN'],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/payments/signing-links/:id/cancel',
    pathParams: { id: 'signing_link_id' },
  },
  mcp: {
    name: 'gnubok_cancel_payment_signing_link',
    title: 'Cancel Payment Signing Link',
    description:
      'Stage cancelling an open payment signing link, so gnubok_request_payment_signature can make a new one for the same payments ' +
      '(the signer lost the mail). The link stops working; no payment is cancelled. Preview state in_signing: a BankID was started; a new link is refused for now.',
    visibility: 'search',
    keywords: ['avbryt signeringslänk', 'avbryt länken', 'ny signeringslänk', 'skicka om signeringslänk', 'tappat bort länken', 'återkalla signeringslänk'],
    stage: {
      pendingType: 'cancel_payment_signing_link',
      title: (_input, preview) => {
        const recipient = typeof preview?.recipient_email === 'string' ? ` (${preview.recipient_email})` : ''
        return stagedTitle('cancel_payment_signing_link')`Avbryt signeringslänk för bankbetalningar${recipient}`
      },
      preview: (_input, { recipient_email, ...preview }) => ({ ...preview, email: recipient_email }),
    },
  },
  run: (ctx, { signing_link_id }, { dryRun }) => cancelPaymentSigningLink(ctx, { signingLinkId: signing_link_id, dryRun }),
})

export const PAYMENT_SIGNING_LINK_OPERATIONS = [paymentSigningLinksCreate, paymentSigningLinksCancel] as const
