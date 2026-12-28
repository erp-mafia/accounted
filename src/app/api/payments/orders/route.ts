import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { sessionFailureResponse } from '@/lib/operations/session'
import { preparePaymentOrders } from '@/lib/payments/orders/prepare'
import type { SkattekontoPaymentWarning } from '@/lib/payments/orders/prepare-skattekonto'
import { salaryPaymentsNotPaidOut } from '@/lib/payments/orders/failed-payments'
import { paymentsLookingPaid } from '@/lib/payments/orders/looks-paid'
import { maybeSignedOrders } from '@/lib/payments/orders/maybe-signed'
import { skattekontoOrdersDuplicates } from '@/lib/payments/orders/skattekonto-day'
import {
  BANK_HELD_PAYMENT_ORDER_STATUSES,
  endedAtBank,
  isBankConfirming,
  isKeptInStoppedSigning,
  isNotFoundAtBank,
  isSignableAgain,
  PAYMENT_ORDER_STATUSES,
  seenAtBankAt,
} from '@/lib/payments/orders/status'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { INVOICE_DOCUMENT_COLUMNS } from '@/lib/payments/orders/invoice-document'
import { secondSignatureHere, secondSignatureViaApi, signingsWithOneLetGo } from '@/lib/payments/orders/second-signature'
import { latestApprovalNotes } from '@/lib/payments/orders/approval-note'
import { paymentOrderEndings, type PaymentOrderEnding } from '@/lib/payments/orders/order-ending'
import { correctedSalariesToSettle } from '@/lib/salary/payment/earlier-pay'
import { openSupplierCreditsOrNone } from '@/lib/supplier-invoices/open-credits'

const PrepareSchema = z.object({
  supplier_invoice_ids: z.array(z.uuid()).min(1).max(100),
  cash_account_id: z.uuid(),
  execution_date: z.iso.date().nullish(),
  use_stated_payee_for: z.array(z.uuid()).max(100).optional(),
  /** Every rule runs and the lines that would be created are answered; nothing is written. The dialog's preview. */
  dry_run: z.boolean().optional(),
})

/** The payments listed: the newest, and with them any older one the bank does not find. */
const MOST_LISTED = 200

/**
 * GET /api/payments/orders: the company's bank payment orders, newest first.
 * ?status=draft,approved narrows; ?supplier_invoice_id=... finds one invoice's orders,
 * ?salary_run_id=... one salary run's payments.
 * not_found_at_bank: the bank does not find the payment, and it probably leaves
 * all the same (isNotFoundAtBank): a person looks in the online bank and
 * answers, so sign_again, signing_stopped and sign_second are not said of it.
 * seen_at_bank_at: when a person found such a payment there (seenAtBankAt).
 * maybe_signed: unsigned as far as the bank says, but signed together with one
 * that is or may be signed, so it may leave too (maybe-signed.ts): neither
 * sign_again nor signing_stopped is said of it.
 * bank_confirming: signed, and the bank has not confirmed the payment yet.
 * sign_again: unsigned at the bank in a signing nobody is in (isSignableAgain).
 * signing_stopped: unsigned at the bank in a signing that stopped (the bank
 * did not confirm its cancel, or takes no more BankID on it): not on its way,
 * a person cancels it (isKeptInStoppedSigning). So is one whose second
 * signature is given nowhere any more (signingsWithOneLetGo), which
 * second_signature_let_go says of any payment, one the bank does not find too.
 * ended_at_bank: it ended at the bank with what it was to pay still to pay
 * (endedAtBank).
 * sign_second: the bank waits for another signatory and takes that signature
 * through the API, so they sign here: decided per signing, as Kontrasignera
 * signs the whole basket (second-signature.ts).
 * possible_duplicates: on a payment to the skattekonto the sign dialog opens
 * on (approved, sign_again or sign_second), the payments of the same amount
 * that may already pay what it pays (skattekontoOrdersDuplicates), for the
 * dialog to name before the BankID starts.
 * looks_paid: on a payment that can still be signed (a draft, or one the sign
 * dialog opens on), why the salary or the supplier invoice it pays looks paid
 * already (paymentsLookingPaid), for the row to say and the dialog to name.
 * not_paid_out: with ?salary_run_id=, the salary has not gone out and Att göra
 * asks for it (salaryPaymentsNotPaidOut), for the run to say.
 * approval_note: on an order approved through the API on behalf of a person in
 * the caller's own system, who that was, from its latest approval (approval-note.ts).
 * cancelled_by, last_signing_failure: who cancelled a cancelled order, and how
 * the order's latest BankID ended when it ended unsigned, from its history
 * (order-ending.ts); absent when the history does not say.
 */
export const GET = withRouteContext('payment_orders.list', async (request, { supabase, companyId, log }) => {
  const url = new URL(request.url)
  const statuses = (url.searchParams.get('status') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is (typeof PAYMENT_ORDER_STATUSES)[number] => (PAYMENT_ORDER_STATUSES as readonly string[]).includes(s))
  const invoiceId = url.searchParams.get('supplier_invoice_id')
  const salaryRunId = url.searchParams.get('salary_run_id')

  // Named columns: what a person needs to follow a payment, never internals
  // such as the idempotency key. provider_error_message is a sanitised text.
  // The invoice brings what its document states, so the approver checks the
  // payment against the supplier's own invoice. provider_payment_id,
  // provider_not_found_at and the user in cancelled_by are read for the flags
  // only and left out of the answer.
  const read = () => {
    let query = supabase
      .from('payment_orders')
      .select(
        `id, purpose, supplier_invoice_id, salary_run_id, employee_id, batch_id, status, amount, currency, requested_execution_date, cash_account_id, payee_type, payee_bankgiro, payee_plusgiro, payee_clearing, payee_account, payee_iban, payee_name, payee_source, payee_check, reference_type, reference, counter_account, end_to_end_id, provider, provider_payment_id, provider_status, provider_status_at, provider_error_code, provider_error_message, create_started_at, outcome_unknown_at, provider_not_found_at, seen_at_bank_at, fx_total_amount, fx_fee, approved_by, approved_at, submitted_at, signed_at, executed_at, cancelled_at, cancelled_by, matched_at, created_at, updated_at, supplier_invoice:supplier_invoices(supplier_invoice_number, supplier:suppliers(name), ${INVOICE_DOCUMENT_COLUMNS})`,
      )
      .eq('company_id', companyId)
      .order('created_at', { ascending: false })
    if (statuses.length) query = query.in('status', statuses)
    if (invoiceId && z.uuid().safeParse(invoiceId).success) query = query.eq('supplier_invoice_id', invoiceId)
    if (salaryRunId && z.uuid().safeParse(salaryRunId).success) query = query.eq('salary_run_id', salaryRunId)
    return query
  }
  const { data, error } = await read().limit(MOST_LISTED)
  if (error) throw error
  const rows = data ?? []
  // One the bank does not find holds up others until a person has answered
  // about it, here, so it is listed however many were made after it.
  if (rows.length === MOST_LISTED) {
    const older = await fetchAllRows(({ from, to }) =>
      read()
        .in('status', [...BANK_HELD_PAYMENT_ORDER_STATUSES])
        .not('provider_not_found_at', 'is', null)
        .order('id')
        .range(from, to),
    )
    const newest = new Set(rows.map((row) => row.id))
    rows.push(...older.filter((row) => isNotFoundAtBank(row) && !newest.has(row.id)))
  }

  // An order still awaiting_signature in a signing that finished is not
  // waiting for anyone: the bank is confirming it (isBankConfirming). A
  // submitted order whose payment waits at the bank can be signed again when
  // nobody is in its signing (isSignableAgain), and waits for a person to
  // cancel it when its signing stopped (isKeptInStoppedSigning). Only those
  // orders' signings are read.
  const signingIds = [
    ...new Set(
      rows
        .filter((r) => r.batch_id && (r.status === 'awaiting_signature' || (r.status === 'submitted' && r.provider_payment_id)))
        .map((r) => r.batch_id as string),
    ),
  ]
  const signingStatus = new Map<string, string>()
  if (signingIds.length > 0) {
    const { data: batches, error: batchError } = await supabase
      .from('payment_order_batches')
      .select('id, status')
      .eq('company_id', companyId)
      .in('id', signingIds)
    if (batchError) throw batchError
    for (const b of (batches ?? []) as Array<{ id: string; status: string }>) signingStatus.set(b.id, b.status)
  }
  const waitingForSecond = new Map<string, string[]>()
  for (const r of rows) {
    if (r.status === 'awaiting_second_signer' && r.batch_id) waitingForSecond.set(r.batch_id, [...(waitingForSecond.get(r.batch_id) ?? []), r.id])
  }
  // It signs the whole basket, so it is not offered with a payment the bank
  // does not find, or one let go of here (startSecondSignature refuses both).
  const withOneLetGo = await signingsWithOneLetGo(supabase, companyId, [...waitingForSecond.keys()])
  for (const r of rows) {
    if (r.batch_id && r.status === 'awaiting_second_signer' && (isNotFoundAtBank(r) || withOneLetGo.has(r.batch_id))) waitingForSecond.delete(r.batch_id)
  }
  const viaApi = await secondSignatureViaApi(supabase, companyId, [...waitingForSecond.values()].flat())
  const secondHere = new Set([...waitingForSecond].filter(([, ids]) => secondSignatureHere(ids, viaApi)).map(([batchId]) => batchId))
  const maybeSigned = await maybeSignedOrders(supabase, companyId, rows)
  const listed = rows.map((row) => {
    const signing = row.batch_id ? signingStatus.get(row.batch_id) : null
    const notFound = isNotFoundAtBank(row)
    const neverSigned = !notFound && !maybeSigned.has(row.id)
    const notCountersigned = row.status === 'awaiting_second_signer' && row.batch_id !== null && withOneLetGo.has(row.batch_id)
    return {
      row,
      not_found_at_bank: notFound,
      maybe_signed: maybeSigned.has(row.id),
      bank_confirming: isBankConfirming(row, signing),
      sign_again: neverSigned && isSignableAgain(row, signing),
      signing_stopped: neverSigned && (isKeptInStoppedSigning(row, signing) || notCountersigned),
      second_signature_let_go: notCountersigned,
      ended_at_bank: endedAtBank(row),
      sign_second: row.status === 'awaiting_second_signer' && row.batch_id !== null && secondHere.has(row.batch_id),
    }
  })
  // A payment to the skattekonto the sign dialog opens on (Signera, Signera
  // igen, Kontrasignera): the payments of the same amount that may already
  // pay what it pays. Advisory: a failed read leaves the line out, never the list.
  // One read for all of them, however many.
  const toSign = listed.filter(({ row, sign_again, sign_second }) => row.purpose === 'skattekonto' && (row.status === 'approved' || sign_again || sign_second))
  let duplicates = new Map<string, SkattekontoPaymentWarning[]>()
  try {
    duplicates = await skattekontoOrdersDuplicates(supabase, companyId, toSign.map(({ row }) => row))
  } catch (err) {
    log.warn('payment orders list: skattekonto duplicates not read', { reason: (err as { message?: string })?.message })
  }
  // A payment that can still be signed: why it looks made already, on its row
  // and before the BankID. Advisory like the line above, and never throws.
  const looksPaid = await paymentsLookingPaid(
    supabase,
    companyId,
    listed.filter(({ row, sign_again, sign_second }) => row.status === 'draft' || row.status === 'approved' || sign_again || sign_second).map(({ row }) => row),
  )
  // On one run: the salaries Att göra asks for, their payment ended or never
  // signed. Advisory like the lines above.
  let notPaidOut: ReadonlySet<string> = new Set()
  if (salaryRunId && listed.some(({ ended_at_bank, signing_stopped }) => ended_at_bank || signing_stopped)) {
    try {
      notPaidOut = await salaryPaymentsNotPaidOut(supabase, companyId, salaryRunId, correctedSalariesToSettle)
    } catch (err) {
      log.warn('payment orders list: salaries that have not gone out not read', { reason: (err as { message?: string })?.message })
    }
  }
  // Whose approval an API key relayed (approval-note.ts), for the orders
  // approved now or before. Advisory: a failed read leaves the note out, never the list.
  let approvalNotes = new Map<string, string>()
  try {
    approvalNotes = await latestApprovalNotes(supabase, companyId, rows.filter((r) => r.approved_at).map((r) => r.id))
  } catch (err) {
    log.warn('payment orders list: approval notes not read', { reason: (err as { message?: string })?.message })
  }
  // Who cancelled an order and how its latest BankID ended unsigned, from its
  // history (order-ending.ts). Advisory: a failed read leaves the line out, never the list.
  let endings = new Map<string, PaymentOrderEnding>()
  try {
    endings = await paymentOrderEndings(supabase, companyId, rows)
  } catch (err) {
    log.warn('payment orders list: history not read', { reason: (err as { message?: string })?.message })
  }
  return NextResponse.json({
    data: listed.map(({ row, ...flags }) => {
      const { provider_payment_id: _bankPaymentId, provider_not_found_at: _notFoundAt, cancelled_by: _userId, ...r } = row
      const possible = duplicates.get(row.id)
      const paid = looksPaid.get(row.id)
      const note = approvalNotes.get(row.id)
      const ending = endings.get(row.id)
      return {
        ...r,
        ...flags,
        seen_at_bank_at: seenAtBankAt(row),
        ...(possible ? { possible_duplicates: possible } : {}),
        ...(paid ? { looks_paid: paid } : {}),
        ...(notPaidOut.has(row.id) ? { not_paid_out: true } : {}),
        ...(note ? { approval_note: note } : {}),
        ...(ending?.cancelled_by ? { cancelled_by: ending.cancelled_by } : {}),
        ...(ending?.last_signing_failure ? { last_signing_failure: ending.last_signing_failure } : {}),
      }
    }),
  })
})

/**
 * POST /api/payments/orders: prepare draft bank payments for supplier
 * invoices. Nothing reaches the bank: drafts are approved and then signed
 * with BankID. The rules live in lib/payments/orders/prepare.ts.
 */
export const POST = withRouteContext(
  'payment_orders.prepare',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, PrepareSchema)
    if (!validation.success) return validation.response
    const body = validation.data

    const outcome = await preparePaymentOrders(
      { supabase, companyId, userId: user.id, log },
      {
        supplierInvoiceIds: body.supplier_invoice_ids,
        cashAccountId: body.cash_account_id,
        executionDate: body.execution_date ?? null,
        useStatedPayeeFor: body.use_stated_payee_for,
        today: todayIsoStockholm(),
        dryRun: body.dry_run === true,
      },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) {
      // The paid suppliers' credits still open, beside the dialog's preview (lib/supplier-invoices/open-credits.ts).
      const lines = (outcome.preview.lines ?? []) as Array<{ supplier_invoice_id: string }>
      const openCredits = await openSupplierCreditsOrNone(
        supabase,
        companyId,
        lines.map((line) => line.supplier_invoice_id),
        log,
      )
      return NextResponse.json({ data: { ...outcome.preview, open_credits: openCredits } })
    }
    return NextResponse.json({ data: outcome.data }, { status: 201 })
  },
  { requireWrite: true },
)
