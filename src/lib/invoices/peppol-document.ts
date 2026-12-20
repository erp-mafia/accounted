import type { NextResponse } from 'next/server'
import { dbError } from '@/lib/errors/db-error'
import type { SupabaseClient } from '@supabase/supabase-js'
import { privateNoStore } from '@/lib/api/private-no-store'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import {
  generatePeppolBisBillingInvoice,
  type PeppolAttachmentFile,
  type PeppolInvoiceResult,
  type PeppolValidationIssue,
} from '@/lib/invoices/peppol-bis-billing'
import type { CompanySettings, Customer, Invoice, InvoiceItem } from '@/types'

export type GeneratedPeppolInvoice = Extract<PeppolInvoiceResult, { ok: true }>

export type PeppolInvoiceRecord = Invoice & { customer?: Customer | null; items?: InvoiceItem[] | null }

type RouteLog = Parameters<typeof errorResponseFromCode>[1]

/**
 * The registry code the built response carries (and, for a failed BIS
 * preflight, the issue codes), so a caller can log the refusal without
 * reading the body.
 */
type RefusedPeppolResult = { ok: false; code: string; issues?: string[]; response: NextResponse }

export type LoadPeppolRecordsResult =
  | { ok: true; invoice: PeppolInvoiceRecord; company: CompanySettings }
  | RefusedPeppolResult

export type LoadPeppolDocumentResult =
  | { ok: true; document: GeneratedPeppolInvoice; invoice: PeppolInvoiceRecord; company: CompanySettings }
  | RefusedPeppolResult

export type PeppolRecordRows =
  | { ok: true; invoice: PeppolInvoiceRecord; company: CompanySettings }
  | { ok: false; code: 'INVOICE_NOT_FOUND' | 'INVOICE_SEND_COMPANY_SETTINGS_MISSING' }

/**
 * Fetch the invoice (with customer and lines) and the company settings the
 * Peppol generator needs, with the same explicit `company_id` isolation as the
 * other invoice routes. No HTTP here: the Peppol services
 * (lib/invoices/peppol-send-service.ts) and the routes below share it.
 */
export async function fetchPeppolRecordRows(
  supabase: SupabaseClient,
  companyId: string,
  invoiceId: string,
): Promise<PeppolRecordRows> {
  const { data: invoice, error: invoiceError } = await supabase
    .from('invoices')
    .select(`
      *,
      customer:customers(*),
      items:invoice_items(*)
    `)
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (invoiceError && invoiceError.code !== '22P02') throw dbError(invoiceError, 'Failed to read the invoice for its Peppol document')
  if (!invoice) return { ok: false, code: 'INVOICE_NOT_FOUND' }

  const { data: company, error: companyError } = await supabase
    .from('company_settings')
    .select('*')
    .eq('company_id', companyId)
    .maybeSingle()

  if (companyError) throw dbError(companyError, 'Failed to read the company settings for the Peppol document')
  if (!company) return { ok: false, code: 'INVOICE_SEND_COMPANY_SETTINGS_MISSING' }

  return { ok: true, invoice: invoice as PeppolInvoiceRecord, company: company as CompanySettings }
}

/** The customer-missing refusal, in both languages (the generator needs a buyer). */
export const PEPPOL_CUSTOMER_MISSING_MESSAGE_SV = 'Fakturan saknar en kund som kan användas för Peppol-export.'
export const PEPPOL_CUSTOMER_MISSING_MESSAGE_EN = 'The invoice has no customer available for Peppol export.'

/**
 * Run the BIS Billing 3 generator on loaded records. A missing customer is
 * reported as `customer_missing`; a failed preflight carries the issues.
 * `attachments` are the invoice's files (crm#1545), embedded in the message.
 * `preview` renders a draft with a placeholder number (accounted#44).
 */
export function generatePeppolDocument(
  invoice: PeppolInvoiceRecord,
  company: CompanySettings,
  attachments: PeppolAttachmentFile[] = [],
  options: { preview?: boolean } = {},
): GeneratedPeppolInvoice | { ok: false; reason: 'customer_missing' } | { ok: false; reason: 'invalid'; issues: PeppolValidationIssue[] } {
  if (!invoice.customer) return { ok: false, reason: 'customer_missing' }
  const document = generatePeppolBisBillingInvoice({
    invoice,
    customer: invoice.customer,
    items: invoice.items ?? [],
    company,
    attachments,
    preview: options.preview === true,
  })
  if (!document.ok) return { ok: false, reason: 'invalid', issues: document.issues }
  return document
}

/**
 * Fetch the invoice and company settings as above, answering a refusal as a
 * ready-built response for the routes that stream XML.
 */
export async function loadPeppolRecords(args: {
  supabase: SupabaseClient
  companyId: string
  invoiceId: string
  log: RouteLog
  requestId: string
}): Promise<LoadPeppolRecordsResult> {
  const rows = await fetchPeppolRecordRows(args.supabase, args.companyId, args.invoiceId)
  if (!rows.ok) {
    return {
      ok: false,
      code: rows.code,
      response: privateNoStore(errorResponseFromCode(rows.code, args.log, { requestId: args.requestId })),
    }
  }
  return rows
}

/**
 * Run the BIS Billing 3 generator on already-loaded records and turn a failed
 * preflight into the structured, field-addressable VALIDATION_ERROR envelope.
 */
export function generatePeppolDocumentOrResponse(args: {
  invoice: PeppolInvoiceRecord
  company: CompanySettings
  log: RouteLog
  requestId: string
  preview?: boolean
}): { ok: true; document: GeneratedPeppolInvoice } | RefusedPeppolResult {
  const document = generatePeppolDocument(args.invoice, args.company, [], { preview: args.preview })
  if (document.ok) return { ok: true, document }
  if (document.reason === 'customer_missing') {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      response: privateNoStore(errorResponseFromCode('VALIDATION_ERROR', args.log, {
        requestId: args.requestId,
        messageSv: PEPPOL_CUSTOMER_MISSING_MESSAGE_SV,
        messageEn: PEPPOL_CUSTOMER_MISSING_MESSAGE_EN,
        details: { field: 'invoice.customer' },
      })),
    }
  }
  const first = document.issues[0]
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    issues: document.issues.map((item) => item.code),
    response: privateNoStore(errorResponseFromCode('VALIDATION_ERROR', args.log, {
      requestId: args.requestId,
      messageSv: first?.messageSv,
      messageEn: first?.messageEn,
      details: { issues: peppolIssueDetails(document.issues) },
    })),
  }
}

/** The issue list as the error envelope's details carry it. */
export function peppolIssueDetails(issues: PeppolValidationIssue[]) {
  return issues.map((item) => ({
    code: item.code,
    field: item.field,
    message_sv: item.messageSv,
    message_en: item.messageEn,
  }))
}

/**
 * Load and generate. `preview` is for the download only: it lets a draft
 * without a number through as a marked preview that staging refuses.
 */
export async function loadPeppolDocument(args: {
  supabase: SupabaseClient
  companyId: string
  invoiceId: string
  log: RouteLog
  requestId: string
  preview?: boolean
}): Promise<LoadPeppolDocumentResult> {
  const records = await loadPeppolRecords(args)
  if (!records.ok) return records
  const generated = generatePeppolDocumentOrResponse({
    invoice: records.invoice,
    company: records.company,
    log: args.log,
    requestId: args.requestId,
    preview: args.preview,
  })
  if (!generated.ok) return generated
  return { ok: true, document: generated.document, invoice: records.invoice, company: records.company }
}
