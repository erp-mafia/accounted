import { fetchChartVatTreatments } from '@/lib/bookkeeping/chart-vat-treatments'
import {
  buildSupplierInvoiceCashLines,
  buildSupplierInvoicePaymentLines,
} from '@/lib/bookkeeping/supplier-invoice-entries'
import type { ChartVatTreatments } from '@/lib/bookkeeping/vat-entries'
import type { SupplierSettlementPlan } from '@/lib/invoices/settle-supplier-payment'
import { roundOre } from '@/lib/money'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { CreateJournalEntryLineInput } from '@/types'

/**
 * The verifikat bookSupplierSettlement posts for a plan without rows of the
 * person's own, from the builders it books with and the same arguments. Read
 * by what shows a payment before it is booked: the dashboard's mark-paid
 * preview and the agent's proposal (./mark-supplier-invoice-paid.ts). Writes nothing.
 */
export interface SupplierSettlementRows {
  /** cash: kontantmetoden on a never-booked invoice, the cost and the moms booked at payment. */
  entryType: 'clearing' | 'cash'
  sourceType: 'supplier_invoice_paid' | 'supplier_invoice_cash_payment'
  description: string
  lines: CreateJournalEntryLineInput[]
  /** SEK off 2440; null for a cash entry. */
  clearingSek: number | null
  /** SEK credited to the payment account. */
  paidSek: number
  /** The momskoder a reverse-charge cash entry was built with. */
  chartVatTreatments?: ChartVatTreatments
}

export async function supplierSettlementRows(
  { supabase, companyId }: Pick<OperationContext, 'supabase' | 'companyId'>,
  plan: SupplierSettlementPlan,
): Promise<{ ok: true; rows: SupplierSettlementRows } | Extract<OperationOutcome<never>, { ok: false }>> {
  const { invoice, paymentAccount } = plan
  const supplierName = invoice.supplier?.name ?? undefined

  if (plan.useCashEntry) {
    // The lines come from buildSupplierInvoiceCashLines, the pure builder
    // createSupplierInvoiceCashEntry books from. The dashboard's preview used
    // to re-model the entry by hand and had drifted from it (a non-existent
    // expense_account, VAT subtracted from an ex-VAT line_total, no
    // reverse-charge or SLP lines, no 3740). A SEK invoice with display-only
    // öresavrundning shows the whole-krona payment and the 3740 residual the
    // booking gives it (#2852).
    try {
      // As createSupplierInvoiceCashEntry reads them for the booking.
      const chartVatTreatments = invoice.reverse_charge ? await fetchChartVatTreatments(supabase, companyId) : undefined
      const built = buildSupplierInvoiceCashLines(
        invoice,
        invoice.items ?? [],
        invoice.supplier?.supplier_type || 'swedish_business',
        {
          supplierName,
          paymentAccount,
          // No bank row is known on these doors: the SEK the caller states.
          settledBankSek: plan.input.amountSek,
          chartVatTreatments,
        },
      )
      return {
        ok: true,
        rows: {
          entryType: 'cash',
          sourceType: 'supplier_invoice_cash_payment',
          description: built.description,
          lines: built.lines,
          clearingSek: null,
          paidSek: built.bankSek,
          ...(chartVatTreatments ? { chartVatTreatments } : {}),
        },
      }
    } catch (err) {
      // The refusal the booking gives a foreign invoice with no usable rate
      // (toSekOrThrow), instead of showing 1 EUR as 1 kr.
      if ((err as { code?: unknown })?.code === 'SI_FX_RATE_MISSING') {
        return { ok: false, code: 'SI_FX_RATE_MISSING', details: { invoice_currency: invoice.currency } }
      }
      throw err
    }
  }

  // Clearing: Dr 2440 / Cr the payment account, the invoice's dimensions on
  // both legs, in the SEK the plan resolved: the invoice-currency amount was
  // once previewed (and booked) as if it were kronor (#2955).
  const built = buildSupplierInvoicePaymentLines(invoice, {
    paymentAmount: plan.clearingSek,
    exchangeRateDifference: plan.exchangeRateDifference,
    supplierName,
    paymentAccount,
  })
  return {
    ok: true,
    rows: {
      entryType: 'clearing',
      sourceType: 'supplier_invoice_paid',
      description: built.description,
      lines: built.lines,
      clearingSek: plan.clearingSek,
      paidSek: roundOre(plan.clearingSek - (plan.exchangeRateDifference ?? 0)),
    },
  }
}
