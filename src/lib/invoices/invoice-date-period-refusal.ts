/**
 * Why no open fiscal year takes the verifikat of a document on its own date,
 * as a refusal the person can act on. One answer for every door that issues
 * one: the issue step of an invoice (issue-and-book-invoice.ts) and of a
 * credit note (issue-credit-note.ts), and the credit's check of its date
 * before anything is written (credit-invoice.ts). The date is read the way
 * the Bokför step reads it (book-service.ts), so all of them answer it alike.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { checkPeriodLock, type PeriodLockVerdict } from '@/lib/api/v1/check-period-lock'
import { noFiscalYearMessages } from '@/lib/invoices/no-fiscal-year-messages'

/** Why no open fiscal period covers an invoice date, as a refusal the person can act on. */
export interface InvoiceDatePeriodRefusal {
  errorCode: 'INVOICE_BOOK_NO_FISCAL_PERIOD' | 'PERIOD_LOCKED'
  details: Record<string, unknown>
  /** INVOICE_BOOK_NO_FISCAL_PERIOD: the sentence that names the date and what to do. */
  messageSv?: string
  messageEn?: string
}

/**
 * Whether the person can give the document another date: a draft invoice
 * can, a credit note keeps the day it was made (its draft is not editable),
 * so its only way on is the year.
 */
export interface InvoiceDateRefusalOptions {
  dateCanChange: boolean
}

/**
 * No fiscal year covers the date: INVOICE_BOOK_NO_FISCAL_PERIOD, the code
 * the Bokför step answers, with details.invoiceDate and a sentence that names
 * the date and the ways on.
 */
export function noFiscalYearRefusal(invoiceDate: string, options: InvoiceDateRefusalOptions): InvoiceDatePeriodRefusal {
  return {
    errorCode: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
    details: { invoiceDate },
    ...noFiscalYearMessages(invoiceDate, options.dateCanChange),
  }
}

/**
 * The refusal for the verdict on a date (checkPeriodLock). No fiscal year
 * covers it: noFiscalYearRefusal. A closed year, a locked period, or the
 * company lock date: PERIOD_LOCKED with the reason and the year, as the
 * Bokför step answers it. Null when the date has an open period, or its
 * periods could not be read: the caller keeps its own failure.
 */
export function invoiceDateVerdictRefusal(
  verdict: PeriodLockVerdict,
  invoiceDate: string,
  options: InvoiceDateRefusalOptions,
): InvoiceDatePeriodRefusal | null {
  if (verdict.reason === 'no_fiscal_period') return noFiscalYearRefusal(invoiceDate, options)
  if (verdict.locked && verdict.reason !== 'lookup_failed') {
    return {
      errorCode: 'PERIOD_LOCKED',
      details: {
        reason: verdict.reason,
        ...(verdict.fiscal_period_id ? { fiscal_period_id: verdict.fiscal_period_id } : {}),
        invoice_date: invoiceDate,
      },
    }
  }
  return null
}

/** invoiceDateVerdictRefusal on the date's verdict, read now. */
export async function invoiceDatePeriodRefusal(
  supabase: SupabaseClient,
  companyId: string,
  invoiceDate: string,
  options: InvoiceDateRefusalOptions,
): Promise<InvoiceDatePeriodRefusal | null> {
  return invoiceDateVerdictRefusal(await checkPeriodLock(supabase, companyId, invoiceDate), invoiceDate, options)
}
