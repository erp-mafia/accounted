/**
 * POST /api/v1/companies/{companyId}/invoices/{id}/credit
 *
 * Issues a credit note (kreditfaktura) against the invoice identified by `:id`.
 * Per ML 17 kap 22-23§, a kreditfaktura references the original invoice's
 * löpnummer and carries reversed-sign amounts.
 *
 * The whole credit is creditInvoice (lib/invoices/credit-invoice.ts), the
 * service the dashboard and the MCP executor use: the guards (a credit note
 * cannot be credited), the period of today checked before anything is
 * written, the credit note mirrored line for line from the original (ROT/RUT,
 * periodisering, override revenue accounts, payee), the reversing verifikat
 * and only then the original flipped to 'credited'. Fail closed: when the
 * verifikat cannot be posted the credit note stays a draft for a retry and
 * the original is untouched. This route parses and maps.
 *
 * Idempotent (mandatory Idempotency-Key). Dry-runnable: under dry-run NO row
 * is created.
 *
 * Optional body: { reason?: string, lines?: [{ line_id, quantity }] }.
 * `reason` populates the credit note's `notes` field (default "Krediterar
 * faktura <original>"). `lines` credits only those rows of the original, for
 * those quantities (lib/invoices/partial-credit.ts); without it the credit
 * note mirrors the whole invoice.
 */

import { z } from 'zod'
import { created } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { CREDIT_NOTE_NOT_DELIVERED, creditInvoice } from '@/lib/invoices/credit-invoice'
import { withAmountToPay, type AmountToPayRow } from '@/lib/invoices/amount-to-pay-fields'

const CreditNoteLine = z.object({
  line_id: z.string().uuid().describe('The id of a row of the original invoice (items[].id).'),
  quantity: z
    .number()
    .finite()
    .positive()
    .describe('How much of the row to credit, in the row\'s own unit; at most what earlier credits left of it.'),
})

const CreditNoteRequest = z.object({
  reason: z.string().max(2000).optional(),
  lines: z
    .array(CreditNoteLine)
    .min(1)
    .max(500)
    .optional()
    .describe('Credit only these rows of the original, each for a quantity. Omit to credit the whole invoice.'),
})

const CREDIT_NOTE_RESPONSE_COLUMNS =
  'id, invoice_number, customer_id, invoice_date, due_date, delivery_date, status, currency, exchange_rate, exchange_rate_date, subtotal, subtotal_sek, vat_amount, vat_amount_sek, total, total_sek, ore_rounding, credited_ore_rounding, vat_treatment, vat_rate, moms_ruta, vat_treatment_override, delivery_country, vat_registration_id, seller_vat_number, your_reference, our_reference, notes, reverse_charge_text, credited_invoice_id, document_type, paid_at, paid_amount, remaining_amount, default_dimensions, created_at, updated_at'

// The issue step's follow-up failures, as response warning codes.
const PARTIAL_FAILURE_WARNING_CODES: Record<string, string> = {
  pdf_archive: 'PDF_ARCHIVE_FAILED',
}

const CreditNoteCreated = z.object({
  id: z.string().uuid(),
  invoice_number: z.string(),
  credited_invoice_id: z.string().uuid(),
  status: z.literal('sent'),
  total: z.number(),
  // What the credit note gives back after öresavrundning, as its PDF prints
  // it (crm#1480, crm#1487): the mirror of the original's amount_to_pay, or
  // what was paid when the original is paid.
  amount_to_pay: z.number(),
  ore_rounding_amount: z.number(),
  // The credited invoice's own rounding choice, frozen at issue; false on a
  // partial credit note.
  ore_rounding: z.boolean().nullable(),
  credited_ore_rounding: z
    .number()
    .nullable()
    .optional()
    .describe(
      'The öresavrundning of the invoice this credit note takes back (it is in ore_rounding_amount and amount_to_pay): on the partial credit note that settles the rest of the invoice, and on a credit note of the whole of a paid invoice, where 0 means that the payment left none. Null on a partial credit note that takes none back, on any other credit note, and when the payment does not settle it (a fee, an overpayment that was kept, an invoice paid before it came to Accounted): the credit note then mirrors the original\'s amount_to_pay.',
    ),
  journal_entry_id: z.string().uuid().nullable(),
  original_journal_entry_id: z.string().uuid().optional(),
  warnings: z
    .array(z.object({ code: z.string(), message: z.string() }))
    .optional(),
})

registerEndpoint({
  operation: 'invoices.credit',
  method: 'POST',
  path: '/api/v1/companies/:companyId/invoices/:id/credit',
  summary: 'Issue a credit note (kreditfaktura) against an invoice.',
  description:
    'Creates and issues a credit note referencing the original invoice. The credit note mirrors the original line for line with reversed-sign amounts (the same VAT, revenue accounts, ROT/RUT and periodisering fields, and payee) and gets invoice_number=KR-<original> (a self-billed original: KR-<its external number>). Posts a reversing journal entry (Debit revenue + Debit output VAT / Credit AR 1510; on ROT/RUT Credit 1513 for Skatteverket\'s share and 1510 for the customer\'s; Debit 29xx where revenue is still deferred, and the accrual schedule stops) whenever the original sale reached the ledger: always under faktureringsmetoden, and under kontantmetoden once the original was paid or otherwise booked (status paid, a linked verifikat, a payment date, or a non-zero paid amount). Only a kontantmetod invoice carrying none of those signals is credited without an entry, because nothing has been recognised yet. Under deferred booking (defer_invoice_booking) an original that was never booked is booked first on its own invoice date, exactly as POST /invoices/{id}/book does (original_journal_entry_id), then credited; when that booking is refused the credit is refused before anything is written (400 INVOICE_CREDIT_ORIGINAL_PERIOD_LOCKED or INVOICE_CREDIT_ORIGINAL_BOOK_FAILED). The original transitions to status=credited once the entry exists. Partial credit: send lines=[{line_id, quantity}] (line_id is a row id of the original: items[].id from GET /invoices/{id}?expand=items) to credit only those rows for those quantities. Each credited row keeps the original row\'s price, discount, VAT rate and revenue account; its net and VAT are computed for the credited quantity by the same rules as any invoice row, and a quantity that takes all that is left of a row credits exactly what is left of it. The credit note is numbered KR-<original>-<n> (n counts the original\'s credit notes) and books its own reversing entry from its own rows. The original keeps its payment status and its remaining_amount drops to total - paid - every issued credit note (a draft does not count); payments and matching then take that open amount. The credit that makes the credit notes cover the whole total moves the original to status=credited. A quantity above what earlier credits left of a row returns 400 INVOICE_CREDIT_QUANTITY_EXCEEDS_REMAINING; a full credit (no lines) of a partly credited invoice returns 400 INVOICE_CREDIT_PARTIALLY_CREDITED. This first version refuses partial credit (400 INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED, details.reason) of a foreign-currency invoice (foreign_currency), a ROT/RUT invoice (rot_rut), one with periodisering (accrual), an unpaid invoice under kontantmetoden (cash_method_unpaid), one whose rows do not add up to its totals (lines_not_header), one with a negative row such as a rabatt (negative_rows) and one already carrying a full or unlinked credit note (unlinked_credit_note): credit those in full. A retry of a partial credit whose issue stopped (500 INVOICE_CREDIT_ISSUE_INCOMPLETE or INVOICE_CREDIT_REPAIR_REQUIRED) with the same lines finishes that same credit note; any other partial credit of the invoice meanwhile returns 409 INVOICE_CREDIT_PARTIAL_UNFINISHED naming it. Two partial credits of the same rows at the same moment cannot both be kept: the one that no longer fits returns 409 INVOICE_CREDIT_PARTIAL_CONCURRENT and keeps nothing. The credit note keeps the credited invoice\'s öresavrundning choice (ore_rounding), so its amount_to_pay and ore_rounding_amount mirror the original\'s with the opposite sign whatever the company setting is today. A paid SEK invoice without a ROT/RUT deduction is credited with what was paid instead: 999.75 that asked for 1000 gives amount_to_pay -1000 when 1000 was paid and -999.75 when 999.75 was (credited_ore_rounding -0.25 and 0). When the payment does not settle it (credited_ore_rounding null), the original\'s amount_to_pay is mirrored. The credit note is dated today (Europe/Stockholm). When the credit posts a reversing entry, that date is checked before anything is written: a locked or closed period returns 400 INVOICE_CREDIT_PERIOD_LOCKED, and a day no fiscal year covers 400 INVOICE_BOOK_NO_FISCAL_PERIOD (details.invoiceDate), as POST /invoices/{id}/book answers that date: create the fiscal year (POST /fiscal-periods) and send the request again with a new Idempotency-Key. A credit without an entry (an unpaid kontantmetod original) needs no open period. Idempotent and dry-runnable. Emits credit_note.created. It delivers nothing and records no delivery: every response carries warning CREDIT_NOTE_NOT_DELIVERED, so fetch GET /invoices/{id}/pdf and send it to the customer yourself. When a ROT, RUT or grön teknik begäran om utbetalning carries the invoice, a second warning (Swedish message) says what the credit means there: ROT_RUT_PAYOUT_DECIDED (Skatteverket decided a payout on it: an amount paid back to the buyer must be reported to Skatteverket without delay, lag 2009:194 13 § and for grön teknik lag 2020:1066 12 §, in the same year most simply with form SKV 4533), ROT_RUT_PAYOUT_SUBMITTED (the begäran is marked as uploaded but not decided: Skatteverket takes corrections through Ställ en fråga eller lämna ett svar) or ROT_RUT_PAYOUT_NOT_UPLOADED (its file is not marked as uploaded: the begäran can be cancelled before it is).',
  useWhen:
    'You need to legally cancel an issued invoice (ML 17 kap 22-23§). The original invoice cannot be edited once issued: credit it and reissue corrected.',
  doNotUseFor:
    'Cancelling a draft (DELETE the draft instead). Crediting an amount that is not a row of the invoice (a discount after the fact): not supported yet. Refunding a payment without crediting a sale (book the refund via the journal-entries API).',
  pitfalls: [
    'Idempotency-Key is mandatory. Retried credits with the same key replay the cached response: no duplicate credit note is created.',
    'The original invoice must be in sent / paid / overdue status. Drafts, cancelled invoices, and already-credited invoices are rejected with specific error codes. A credit note cannot itself be credited (400 INVOICE_CREDIT_NOT_INVOICE).',
    'Fails closed: when the reversing entry cannot be posted the request fails (500 INVOICE_CREDIT_ISSUE_INCOMPLETE with details.failure_steps), the credit note stays a draft and the original is untouched; retry once the cause is fixed and the same credit note is issued. A retry checks a draft kept from an earlier day on its own date first (400 INVOICE_CREDIT_PERIOD_LOCKED or INVOICE_BOOK_NO_FISCAL_PERIOD). When the entry itself finds no open fiscal year on the credit note\'s date (the year closed or missing after that check, or a retry of a partial credit made the same day), the answer is 400 INVOICE_BOOK_NO_FISCAL_PERIOD, or PERIOD_LOCKED for a closed year, once the credit note is a draft again; a credit note that could not be put back to draft answers 500 INVOICE_CREDIT_ISSUE_INCOMPLETE as above. 500 INVOICE_CREDIT_REPAIR_REQUIRED means the entry posted but a later step did not finish: retrying completes it.',
    'Without lines the credit-note items mirror the original\'s lines with negated values. With lines, only those rows are credited, for the quantities given; read the row ids from GET /invoices/{id}?expand=items (items[].id). A partial credit leaves the original in its payment status with a lower remaining_amount, and only the credit that covers the rest moves it to credited.',
    'A partial credit note has ore_rounding=false: it prints and books its exact amounts, and its VAT is that of the credited rows. The öresavrundning of the invoice stays with what is left of it: with 299.93 of 999.75 invoiced as 1000 credited, remaining_amount is 699.82 and 1510 carries 700.07, and a payment of 699.82 clears both, with 0.25 on 3740. When the rest is credited instead, the partial credit that credits the last of the invoice (less than 1 krona is left) takes back the öre a payment has not, as a row of its own on 3740 without VAT (credited_ore_rounding, ore_rounding_amount): total -699.82, amount_to_pay -700.07.',
    'Under kontantmetoden a journal entry is posted only when the original carries a booking signal (status paid, a linked verifikat, a payment date, or a non-zero paid amount): crediting an invoice with none of those creates the row without an entry (the deferral is correct, not a failure). Use the dry run to read `would_create_journal_entry` before committing.',
  ],
  example: {
    request: { reason: 'Felaktig kund' },
    response: {
      data: {
        id: 'ccccccc-c…',
        invoice_number: 'KR-2026-0042',
        credited_invoice_id: '0e9c…',
        status: 'sent',
        total: -12500,
        amount_to_pay: -12500,
        ore_rounding_amount: 0,
        ore_rounding: true,
        journal_entry_id: '8b4b…',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'invoices:write',
  risk: 'high',
  idempotent: true,
  reversible: false,
  dryRunSupported: true,
  request: { body: CreditNoteRequest },
  response: { success: dataEnvelope(CreditNoteCreated) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'invoices.credit',
  async (request, ctx, params) => {
    const { id } = await params.params

    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Invoice id must be a UUID.' },
      })
    }
    const originalId = idParse.data

    if (!z.string().uuid().safeParse(ctx.companyId).success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'companyId', message: 'companyId must be a UUID.' },
      })
    }

    // Body is optional. Empty POST is valid (uses default notes).
    let rawBody: unknown = null
    try {
      const text = await request.text()
      if (text.trim()) rawBody = JSON.parse(text)
    } catch {
      // A body that cannot be read as JSON is the caller's error: answered as a 400.
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'body', message: 'Body is not valid JSON.' },
      })
    }

    let reason: string | undefined
    let lines: z.infer<typeof CreditNoteLine>[] | undefined
    if (rawBody) {
      const parsed = CreditNoteRequest.safeParse(rawBody)
      if (!parsed.success) return v1ValidationError(ctx, parsed.error)
      reason = parsed.data.reason
      lines = parsed.data.lines
    }

    const result = await creditInvoice(
      { supabase: ctx.supabase, companyId: ctx.companyId!, userId: ctx.userId, log: ctx.log },
      originalId,
      { reason, lines },
      { dryRun: ctx.dryRun },
    )

    if (!result.ok) {
      if (result.code === 'UNKNOWN_ERROR') {
        return v1ErrorResponse(result.error ?? new Error('credit failed'), ctx.log, { requestId: ctx.requestId })
      }
      if (result.failures?.length) {
        ctx.log.error('invoices.credit: issue incomplete', undefined, {
          invoiceId: originalId,
          companyId: ctx.companyId,
          code: result.code,
          failures: result.failures,
        })
      }
      // A date no fiscal year covers names the date and the year to create
      // (invoice-date-period-refusal.ts), as :book, :mark-sent and :send do.
      return v1ErrorResponseFromCode(result.code, ctx.log, {
        requestId: ctx.requestId,
        ...(result.details ? { details: result.details } : {}),
        ...(result.messageSv ? { messageSv: result.messageSv, messageEn: result.messageEn } : {}),
      })
    }

    if (result.dryRun) {
      const [preview] = await withAmountToPay(ctx.supabase, ctx.companyId!, [
        result.preview as unknown as AmountToPayRow,
      ])
      return dryRunPreview(preview, { requestId: ctx.requestId, log: ctx.log })
    }

    const { data: creditNote, error: readErr } = await ctx.supabase
      .from('invoices')
      .select(CREDIT_NOTE_RESPONSE_COLUMNS)
      .eq('company_id', ctx.companyId!)
      .eq('id', result.creditNoteId)
      .single()
    if (readErr || !creditNote) {
      return v1ErrorResponse(readErr ?? new Error('credit note not found after issue'), ctx.log, {
        requestId: ctx.requestId,
      })
    }

    const [withAmounts] = await withAmountToPay(ctx.supabase, ctx.companyId!, [
      creditNote as unknown as AmountToPayRow,
    ])

    const warnings = [
      CREDIT_NOTE_NOT_DELIVERED,
      ...result.partialFailures.map((failure) => ({
        code: PARTIAL_FAILURE_WARNING_CODES[failure.step] ?? 'ISSUE_FOLLOW_UP_FAILED',
        message: failure.reason,
      })),
      ...(result.deductionNotice ? [result.deductionNotice] : []),
    ]

    ctx.log.info('invoices.credit success', {
      creditNoteId: result.creditNoteId,
      originalInvoiceId: originalId,
      companyId: ctx.companyId,
      userId: ctx.userId,
      journalEntryId: result.journalEntryId,
      hadWarnings: result.partialFailures.length > 0,
    })

    return created(
      {
        ...withAmounts,
        journal_entry_id: result.journalEntryId,
        ...(result.originalJournalEntryId ? { original_journal_entry_id: result.originalJournalEntryId } : {}),
        warnings,
      },
      { requestId: ctx.requestId },
    )
  },
  { requireIdempotencyKey: true },
)
