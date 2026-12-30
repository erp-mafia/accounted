/**
 * supplier-invoices.match-ready-payments (gnubok_match_ready_supplier_payments):
 * the bank rows that pay a supplier invoice exactly as Accounted proposed it,
 * matched under one approval, the agent's way to Att bokföra's "färdigt
 * förslag: matcha" (lib/invoices/ready-supplier-payments.ts).
 *
 * Medium risk, as match_transaction_invoice, the customer side's match of one
 * bank row to one invoice: the caller names no amount, account or split, the
 * pair is Accounted's own proposal to the öre, each booking is the row's own
 * match door and is undone by storno. A payment split over several invoices
 * stays gnubok_match_batch_allocate, high risk and one approval per row.
 * MCP only: the app has the press and the v1 API the single match.
 */
import { z } from 'zod'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import {
  READY_SUPPLIER_PAYMENT_OUTCOMES,
  READY_SUPPLIER_PAYMENTS_MAX,
  matchReadySupplierPayments,
} from '@/lib/invoices/ready-supplier-payments'
import { defineOperation } from './types'

const PaymentRowSchema = z.object({
  transaction_id: z.string(),
  date: z.string().nullable(),
  description: z.string().nullable(),
  amount: z.number().nullable(),
  currency: z.string().nullable(),
  supplier_invoice_id: z.string().nullable(),
  supplier_name: z.string().nullable(),
  supplier_invoice_number: z.string().nullable(),
  outcome: z
    .enum(READY_SUPPLIER_PAYMENT_OUTCOMES)
    .describe(
      'matched (match: will be, in the staged preview); left_out: not a ready match, code says why; refused: the match door refused, code is its error code; failed: retry; not_started: stage again.',
    ),
  code: z.string().nullable(),
  journal_entry_id: z.string().nullable(),
})

export const supplierInvoicesMatchReadyPayments = defineOperation({
  id: 'supplier-invoices.match-ready-payments',
  kind: 'write',
  scope: 'transactions:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: "Match the bank rows that pay a supplier invoice exactly, as Accounted proposed, under one approval.",
    description:
      "Att bokföra's ready-made matches for supplier payments: every open outgoing bank row whose suggested supplier invoice (suggested_match) it pays to the öre in the invoice's currency, where no other open row points at the same invoice and the bank holds no payment order for it. Each pair is booked as when a person confirms the suggestion on the row: the payment verifikat (2440 against the bank account, or under kontantmetoden the invoice's cost and ingående moms; under defer_invoice_booking the registration first), the invoice paid. Oldest bank row first; a pair refused at approval is answered on its row and never stops the others. Anything else stays with the row: a part payment, an excess, another currency, two rows for one invoice, a bank-held payment.",
    useWhen:
      'Outgoing bank rows already carry Accounted\'s own supplier invoice suggestion (suggested_match in gnubok_list_uncategorized_transactions) and the user wants them matched together.',
    doNotUseFor:
      'A payment of several invoices, a part payment or a payment that differs from the invoice: gnubok_match_batch_allocate, one bank row per proposal. Customer payments: gnubok_auto_match_period.',
    pitfalls: [
      `At most ${READY_SUPPLIER_PAYMENTS_MAX} pairs per proposal, oldest first: the rest are answered over_limit; stage again after the approval.`,
      'Only Accounted\'s own exact suggestions: a row left out says why in code (stale, amount_differs, shared, held_payment, unchecked, not_ready). Match those one by one.',
      'SUPPLIER_READY_PAYMENTS_NONE when no row is ready (details.payments says why for each).',
      'The approval selects again: a pinned pair whose row or invoice changed since staging is left out (changed or the new reason), the rest are booked.',
      'Under defer_invoice_booking the staged preview states what the registration booked first debits (registration_total_sek). Null: it could not be worked out, on the first such pair or on every pair, and a key with an approval limit cannot approve the proposal. Reject it, then stage again, without that row if it stays null.',
      'payments lists the pairs and at most 100 rows left out; skipped_count counts every row not booked.',
    ],
    example: {
      request: {},
      response: {
        data: {
          matched_count: 1,
          skipped_count: 1,
          payments: [
            {
              transaction_id: '7c1e…',
              date: '2026-11-03',
              description: 'Leverantör AB',
              amount: -1250,
              currency: 'SEK',
              supplier_invoice_id: '3b4c…',
              supplier_name: 'Leverantör AB',
              supplier_invoice_number: '55012',
              outcome: 'matched',
              code: null,
              journal_entry_id: '6d7e…',
            },
            {
              transaction_id: '9a42…',
              date: '2026-11-04',
              description: 'Annan AB',
              amount: -800,
              currency: 'SEK',
              supplier_invoice_id: '4c5d…',
              supplier_name: null,
              supplier_invoice_number: null,
              outcome: 'left_out',
              code: 'amount_differs',
              journal_entry_id: null,
            },
          ],
        },
        meta: { request_id: 'req_…', api_version: '2026-05-12' },
      },
    },
  },
  input: z
    .object({
      transaction_ids: z
        .array(z.string().uuid())
        .min(1)
        .max(500)
        .optional()
        .describe('Only these bank rows (gnubok_list_uncategorized_transactions). Leave out for every open row with a ready match.'),
      matches: z
        .array(z.object({ transaction_id: z.string().uuid(), supplier_invoice_id: z.string().uuid() }).strict())
        .min(1)
        .max(READY_SUPPLIER_PAYMENTS_MAX)
        .optional()
        .describe('Set by the staging: the pairs the approver sees. Each is booked only while it is still the row\'s ready match.'),
    })
    .strict(),
  output: z.object({
    matched_count: z.number().int(),
    skipped_count: z.number().int(),
    payments: z.array(PaymentRowSchema),
  }),
  errorCodes: ['SUPPLIER_READY_PAYMENTS_NONE'],
  mcp: {
    name: 'gnubok_match_ready_supplier_payments',
    title: 'Match Ready Supplier Payments',
    description:
      "Stage Accounted's own exact supplier invoice suggestions (suggested_match) for outgoing bank rows as one proposal, up to 50 rows, as Att bokföra's \"matcha\" does. Part payments, excess, other currency and split payments stay with match_batch_allocate.",
    keywords: [
      'matcha leverantörsbetalningar',
      'leverantörsbetalningar',
      'matcha leverantörsfakturor',
      'färdiga förslag',
      'färdiga matchningar',
      'matcha alla',
      'betalda leverantörsfakturor',
      'match supplier payments',
      'ready matches',
    ],
    stage: {
      pendingType: 'match_ready_supplier_payments',
      title: (_input, preview) => {
        const n = typeof preview?.match_count === 'number' ? preview.match_count : 0
        return n === 1
          ? stagedTitle('match_ready_supplier_payment')`Matcha 1 leverantörsbetalning mot sitt förslag`
          : stagedTitle('match_ready_supplier_payments')`Matcha ${String(n)} leverantörsbetalningar mot sina förslag`
      },
      // The approval is for the pairs the preview names, and only while each
      // is still the row's ready match.
      pinParams: (_input, preview) => ({
        matches: ((preview.payments ?? []) as { transaction_id: string; supplier_invoice_id: string | null; outcome: string }[])
          .filter((row) => row.outcome === 'match' && row.supplier_invoice_id)
          .map((row) => ({ transaction_id: row.transaction_id, supplier_invoice_id: row.supplier_invoice_id as string })),
      }),
    },
  },
  run: (ctx, input, { dryRun }) => matchReadySupplierPayments(ctx, input, { dryRun }),
})
