import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { PRIVATE_NO_STORE_HEADERS, privateNoStore } from '@/lib/api/private-no-store'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import {
  generateInvoiceEmailSubject,
  invoiceEmailEditableTexts,
  invoiceEmailMessage,
} from '@/lib/email/invoice-templates'
import { resolveInvoiceReplyTo } from '@/lib/invoices/email-recipients'
import { invoiceLacksCustomer } from '@/lib/invoices/invoice-customer'
import { readInvoiceSeries } from '@/lib/company/invoice-number-series'
import type { Logger } from '@/lib/logger'
import type { CompanySettings, Customer, Invoice } from '@/types'

/**
 * GET /api/invoices/[id]/preview-email
 *
 * The subject and message a saved document would be emailed with, for the
 * send dialog on its page: read from the same rows POST /api/invoices/{id}/send
 * reads (the invoice, its customer and the company settings) through the same
 * template, so the dialog shows what the send mails. The editor's draft, not
 * yet saved, has POST /api/invoices/preview-email instead.
 *
 * A document without a number yet shows the number the send will most likely
 * give it (peeked, never reserved; none when the series cannot say), as the
 * editor's preview does.
 *
 * Returns { data: { subject, message, editable } }:
 *  - subject / message: as the customer reads them, placeholders filled in;
 *  - editable: { subject, body } with the placeholders left in, what "Redigera
 *    text för den här fakturan" starts from and the send takes back as
 *    email_subject / email_body.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'invoice.preview_saved_email',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    if (!z.string().uuid().safeParse(id).success) {
      return privateNoStore(errorResponseFromCode('VALIDATION_ERROR', log, { requestId }))
    }

    const { data: invoice, error: invoiceError } = await supabase
      .from('invoices')
      .select('*, customer:customers(*)')
      .eq('id', id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (invoiceError || !invoice) {
      return privateNoStore(errorResponseFromCode('INVOICE_NOT_FOUND', log, { requestId }))
    }
    // The customer was deleted while the draft pointed at it.
    if (invoiceLacksCustomer(invoice)) {
      return privateNoStore(errorResponseFromCode('INVOICE_CUSTOMER_MISSING', log, { requestId }))
    }

    const { data: company, error: companyError } = await supabase
      .from('company_settings')
      .select('*')
      .eq('company_id', companyId)
      .maybeSingle()
    if (companyError || !company) {
      return privateNoStore(errorResponseFromCode('INVOICE_SEND_COMPANY_SETTINGS_MISSING', log, { requestId }))
    }

    const typed = invoice as Invoice & { customer: Customer }
    const invoiceNumber = typed.invoice_number ?? (await peekNumber(supabase, companyId, typed, log))

    const emailData = {
      invoice: { ...typed, invoice_number: invoiceNumber ?? '' },
      customer: typed.customer,
      company: company as CompanySettings,
      replyTo: resolveInvoiceReplyTo(company as CompanySettings, user.email) ?? null,
    }

    return NextResponse.json(
      {
        data: {
          subject: generateInvoiceEmailSubject(emailData),
          message: invoiceEmailMessage(emailData),
          editable: invoiceEmailEditableTexts(emailData),
        },
      },
      { headers: PRIVATE_NO_STORE_HEADERS },
    )
  },
)

/** The number the send would give, as GET /api/invoices/next-number peeks it; null when unknown. */
async function peekNumber(
  supabase: SupabaseClient,
  companyId: string,
  row: Pick<Invoice, 'id' | 'document_type'>,
  log: Logger,
): Promise<string | null> {
  const documentType = row.document_type ?? 'invoice'
  if (documentType !== 'invoice' && documentType !== 'proforma') return null
  try {
    const series = await readInvoiceSeries(supabase, companyId, { documentType })
    return series && !series.behind ? series.next_number : null
  } catch (error) {
    log.warn('preview email: next number not readable', { invoiceId: row.id, reason: (error as Error).message })
    return null
  }
}
