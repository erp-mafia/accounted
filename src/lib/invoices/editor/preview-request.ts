import {
  buildInvoiceWritePayload,
  type DeductionItemFields,
  type EditorVatStatement,
  type SelfBillingCarrierFields,
} from '@/lib/invoices/editor-payload'
import { invoiceRateDay } from '@/lib/invoices/invoice-rate-day'

/**
 * The request bodies of the editor's live previews (POST
 * /api/invoices/preview-pdf and preview-email), built from the same form
 * values and through the same body builder as the write path, so what the
 * preview prints is what the saved invoice prints. The preview schemas strip
 * the keys they do not render (accounts, the rows' dimensions); the article
 * link stays for the article number column, and the invoice's own
 * dimensions for the project row.
 */

export interface QuoteValidityFields {
  document_type: string
  due_date: string
  valid_until?: string
}

/**
 * A quote's "Giltig till" is its own field; the shared schemas still want a
 * due_date, so the wire body mirrors valid_until into it. Other document
 * types never send valid_until (undefined disappears in JSON).
 */
export function withQuoteValidity<T extends QuoteValidityFields>(data: T): T {
  if (data.document_type !== 'quote') return { ...data, valid_until: undefined }
  const validUntil = data.valid_until || data.due_date
  return { ...data, due_date: validUntil, valid_until: validUntil }
}

export interface EditorPreviewOptions {
  /** Öresavrundning (component state, not a form field). */
  oreRounding: boolean
  /** Invoice-level default dimensions. */
  defaultDims: Record<string, string>
  /** The number to print: the predicted next number, or the draft's own. */
  invoiceNumber: string | null
  /** The invoice's own VAT treatment, so the preview prints its notice. */
  vatStatement?: EditorVatStatement
  /** The draft is a räntefaktura: the preview prints no late-payment terms, like the sent PDF. */
  lateInterestInvoice?: boolean
}

export function buildEditorPreviewRequest<
  TItem extends DeductionItemFields & { dimensions?: Record<string, string> | null },
  TForm extends SelfBillingCarrierFields & QuoteValidityFields & {
    items: TItem[]
    payment_cash_account_id?: string
  },
>(values: TForm, options: EditorPreviewOptions) {
  return {
    ...buildInvoiceWritePayload(withQuoteValidity(values), {
      oreRounding: options.oreRounding,
      defaultDims: options.defaultDims,
      vatStatement: options.vatStatement,
    }),
    // '' is "the company default" in the form; the preview reads null so.
    payment_cash_account_id: values.payment_cash_account_id || null,
    invoice_number: options.invoiceNumber,
    ...(options.lateInterestInvoice ? { is_late_interest_invoice: true } : {}),
  }
}

/**
 * What a preview's exchange rate is for: the currency and the day the write
 * path reads the rate for. Null for a request without a currency.
 */
export function previewRateKey(
  request: { currency?: string | null; invoice_date?: string | null; delivery_date?: string | null } | null,
): string | null {
  if (!request?.currency) return null
  return `${request.currency}|${invoiceRateDay({ invoice_date: request.invoice_date ?? '', delivery_date: request.delivery_date })}`
}

/** The same key read back from a request body as it was sent (JSON); null when unreadable. */
export function previewRateKeyOfBody(body: string | null): string | null {
  if (!body) return null
  try {
    return previewRateKey(JSON.parse(body))
  } catch {
    // Safe to ignore: the body is the editor's own JSON, and an unreadable
    // one only means its rate is not used (the total counts as unknown).
    return null
  }
}

/** What the preview-pdf response headers say about the render. */
export interface PdfPreviewMeta {
  pageCount: number | null
  /** X-Invoice-Qr: bank_app, swish, payment_link, or none:<reason>. */
  qr: string | null
  /** X-Invoice-Missing: customer, rows, payee. */
  missing: string[]
  /** X-Invoice-Exchange-Rate on a foreign currency (preliminary on a draft). */
  exchangeRate: number | null
  /** X-Invoice-Exchange-Rate-Date: the Riksbank date of that rate. */
  exchangeRateDate: string | null
}

export function readPdfPreviewMeta(headers: { get(name: string): string | null }): PdfPreviewMeta {
  const pages = Number(headers.get('X-Invoice-Page-Count'))
  const rate = Number(headers.get('X-Invoice-Exchange-Rate'))
  const missing = headers.get('X-Invoice-Missing')
  return {
    pageCount: Number.isInteger(pages) && pages > 0 ? pages : null,
    qr: headers.get('X-Invoice-Qr'),
    missing: missing ? missing.split(',').map((m) => m.trim()).filter(Boolean) : [],
    exchangeRate: Number.isFinite(rate) && rate > 0 ? rate : null,
    exchangeRateDate: headers.get('X-Invoice-Exchange-Rate-Date') || null,
  }
}
