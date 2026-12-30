import { NextResponse } from 'next/server'
import { validateBody } from '@/lib/api/validate'
import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { withRouteContext } from '@/lib/api/with-route-context'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createSupplierInvoice } from '@/lib/supplier-invoices/create'
import { loadOpenPaymentInstructions } from '@/lib/supplier-invoices/lifecycle-stages'
import { SETTLED_SUPPLIER_INVOICE_STATUSES } from '@/lib/supplier-invoices/stages'
import { filterSupplierInvoicesByReportedStatus } from '@/lib/supplier-invoices/reported-status'
import { PAYABLE_SUPPLIER_INVOICE_STATUSES } from '@/lib/payments/batch-eligibility'
import type { AttestInvoiceFacts } from '@/lib/supplier-invoices/attest-policy'
import { readAttestHoldOrUnread } from '@/lib/supplier-invoices/attest-hold'
import { isToPayInList, type ListTabInvoice } from '@/lib/supplier-invoices/list-tabs'
import type { ListAttest, ListAttestRow } from '@/lib/supplier-invoices/list-attest'
import { loadListAttest } from '@/lib/supplier-invoices/list-attest-read'
import { scheduleOverdueSupplierPaymentCheck } from '@/lib/operations/supplier-invoice-payment-check'

export const GET = withRouteContext(
  'supplier_invoice.list',
  async (request, ctx) => {
    const { supabase, companyId, log, requestId } = ctx

    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status')
    const supplierId = searchParams.get('supplier_id')
    // attest=1: each open row also says who attested it or whom it waits for
    // (lib/supplier-invoices/list-attest.ts). Only the invoice list asks: the
    // other readers of this door (Att göra, the supplier page) skip the reads.
    const withAttest = searchParams.get('attest') === '1'

    // Paged: the list used to end at 1,000 invoices.
    let data: unknown[]
    try {
      // What the attest policy holds back from payment (paymentWaitsForAttest,
      // the payment file's attest_required): each unsettled row says so, and
      // the Att betala tab and to_pay leave those out (lib/supplier-invoices/to-pay.ts).
      // Never throws: a failed read answers null ("unread"), which the tab
      // reads as not held and the payment state as unknown, so it runs beside
      // the list read.
      const waitsForAttestRead = readAttestHoldOrUnread(supabase, companyId)

      data = await fetchAllRows<unknown>(({ from, to }) => {
        let query = supabase
          .from('supplier_invoices')
          .select('*, supplier:suppliers(id, name)')
          .eq('company_id', companyId)

        // Optional narrowing to one supplier: the supplier detail page only
        // needs that supplier's invoices, not the whole company ledger.
        if (supplierId) {
          query = query.eq('supplier_id', supplierId)
        }

        if (status && status !== 'all') {
          if (status === 'to_pay') {
            // The statuses a payment may be made in; isToPayInList below decides.
            query = query.in('status', [...PAYABLE_SUPPLIER_INVOICE_STATUSES]).eq('auto_debit', false)
          } else if (status === 'unsettled') {
            // Everything not yet settled: what the attest, to-pay and
            // in-payment tabs and their counts are read from. The list
            // paints from this read and the settled history follows behind,
            // so a register of thousands of paid invoices no longer holds up
            // the page.
            query = query.not('status', 'in', `(${[...SETTLED_SUPPLIER_INVOICE_STATUSES].join(',')})`)
          } else {
            // approved and overdue are read from the attest mark and the due
            // date, every other status as stored (reported-status.ts).
            query = filterSupplierInvoicesByReportedStatus(query, status)
          }
        }

        return query.order('due_date', { ascending: true }).order('id', { ascending: true }).range(from, to)
      })
      // Each unsettled invoice carries the payment instruction that already
      // covers it (an open bank payment or payment file), read the same way
      // as the lifecycle stage, so a person deciding what to pay sees that a
      // payment is under way (crm#1243). Null when nothing covers it.
      const rows = data as Array<AttestInvoiceFacts & ListTabInvoice & { id: string; approved_at: string | null }>
      const unsettledIds = rows.filter((r) => !SETTLED_SUPPLIER_INVOICE_STATUSES.has(r.status)).map((r) => r.id)
      const [open, waitsForAttest, attest] = await Promise.all([
        loadOpenPaymentInstructions(supabase, companyId, unsettledIds),
        waitsForAttestRead,
        // Display only: a failed read leaves the rows without it, never the list without rows.
        withAttest
          ? loadListAttest(supabase, companyId, data as ListAttestRow[]).catch((error: unknown) => {
              log.warn('supplier_invoice list attest read failed', {
                error: error instanceof Error ? error.message : String(error),
              })
              return null
            })
          : Promise.resolve<Map<string, ListAttest> | null>(null),
      ])
      const listed = rows.map((r) => ({
        ...r,
        open_payment: open.get(r.id) ?? null,
        waits_for_attest: SETTLED_SUPPLIER_INVOICE_STATUSES.has(r.status) ? false : waitsForAttest(r),
        ...(attest ? { attest: attest.get(r.id) ?? null } : {}),
      }))
      // to_pay is the Att betala tab, row for row (isToPayInList).
      data = status === 'to_pay' ? listed.filter((r) => isToPayInList(r)) : listed
    } catch (error) {
      log.error('supplier_invoice list failed', error)
      return errorResponse(error, log, { requestId })
    }

    // A few overdue invoices are looked for in the bank after this answer
    // (lib/operations/supplier-invoice-payment-check.ts), bounded per company:
    // a payment the bank feed never proposed is proposed as the list is read.
    scheduleOverdueSupplierPaymentCheck(ctx)

    return NextResponse.json({ data })
  },
)

export const POST = withRouteContext(
  'supplier_invoice.create',
  async (request, ctx) => {
    const { user, supabase, companyId, log, requestId } = ctx

    const validation = await validateBody(request, CreateSupplierInvoiceSchema, {
      log,
      operation: 'supplier_invoice.create',
    })
    if (!validation.success) return validation.response

    // Every rule lives in the shared service, so this door and the v1 REST
    // door register an invoice the same way (lib/supplier-invoices/create.ts).
    const result = await createSupplierInvoice(
      { supabase, companyId, userId: user.id, log },
      validation.data,
    )
    if (!result.ok) {
      if (result.error) return errorResponse(result.error, log, { requestId })
      return errorResponseFromCode(result.code, log, {
        requestId,
        details: result.details,
        ...(result.messageSv ? { messageSv: result.messageSv, messageEn: result.messageEn } : {}),
      })
    }
    if (result.dryRun) {
      // Unreachable: this door never asks for a dry run.
      return NextResponse.json({ data: result.preview })
    }

    return NextResponse.json({
      data: {
        ...result.invoice,
        items: result.items,
        registration_journal_entry_id: result.registrationJournalEntryId,
        payment_journal_entry_id: result.paymentJournalEntryId,
        expense_claim: result.expenseClaim,
      },
      ...(result.warnings.length > 0
        ? { warnings: result.warnings.map((w) => ({ code: w.code, message: w.message_sv, message_en: w.message_en })) }
        : {}),
    })
  },
  { requireWrite: true },
)
