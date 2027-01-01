import type { Customer, CompanySettings, InvoiceEmailTextOverrides, PrintedInvoice } from '@/types'
import { formatDate, getCompanyDisplayName } from '@/lib/utils'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getAmountToPay } from '@/lib/bookkeeping/invoice-rounding'
import { companyWithInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { customerGreetingName } from '@/lib/invoices/customer-greeting-name'
import { paidByCustomer } from '@/lib/invoices/paid-by-customer'
import { sellerOrgNumber } from '@/lib/invoices/seller-org-number'
import { sellerRegisteredOffice } from '@/lib/invoices/seller-registered-office'
import { sellerVatNumber } from '@/lib/invoices/seller-vat-number'
import {
  buildInvoicePaymentRows,
  INVOICE_AUTOGIRO_TEXT,
  invoiceAutogiroPayerNumber,
} from '@/lib/invoices/payment-rows'
import type { MailLogo } from '@/lib/signing/logo'
import { applyPlaceholders, escapeHtml, sanitizeSubjectLine, userTextToHtml } from './user-text'

export type EmailLang = 'sv' | 'en'

// Customer-facing labels. Statutory chapter references stay intact in both
// locales. lib/utils.ts formatCurrency() keeps the Swedish "kr" symbol for
// in-app financial UI per the accounting standard; here we want the ISO code
// so a non-Swedish recipient understands the unit.
const LABELS = {
  sv: {
    docInvoice: 'Faktura',
    docCreditNote: 'Kreditfaktura',
    docProforma: 'Proformafaktura',
    docQuote: 'Offert',
    docDeliveryNote: 'Följesedel',
    docOrderConfirmation: 'Orderbekräftelse',
    htmlLang: 'sv',
    documentFrom: (doc: string, sender: string) => `${doc} från ${sender}`,
    documentNumber: (doc: string) => `${doc}nummer:`,
    documentDate: (doc: string) => `${doc}datum:`,
    dueDate: 'Förfallodatum:',
    validUntil: 'Giltig till:',
    // The order confirmation's rows are the order's: its number, its date and
    // the delivery the customer asked for.
    orderNumber: 'Ordernummer:',
    orderDate: 'Orderdatum:',
    requestedDelivery: 'Önskad leverans:',
    orderSummary: 'Sammanfattning av ordern:',
    greeting: (firstName: string) => `Hej${firstName ? ` ${firstName}` : ''},`,
    bodyCreditNote: 'En kreditfaktura som rättar en tidigare faktura är bifogad.',
    bodyInvoice: 'Tack för ditt förtroende! Fakturan är bifogad.',
    bodyQuote: (validUntil: string) => `Tack för ditt intresse! Vår offert är bifogad. Offerten är giltig till ${validUntil}.`,
    questionsQuote: 'Har du frågor om offerten? Svara direkt på det här mejlet så hjälper vi dig.',
    bodyOrderConfirmation: 'Tack för din beställning! Orderbekräftelsen är bifogad.',
    questionsOrderConfirmation: 'Har du frågor om ordern? Svara direkt på det här mejlet så hjälper vi dig.',
    toPay: 'Att betala:',
    // A quote or an order confirmation is not a payment request, so its grand
    // total is a neutral sum.
    totalQuote: 'Summa:',
    payOnline: 'Betala online',
    // The payment rows carry their own labels, shared with the PDF
    // (lib/invoices/payment-rows.ts).
    paymentHeading: 'Betalningsinformation',
    questions: 'Har du frågor om fakturan? Svara direkt på det här mejlet så hjälper vi dig.',
    sincerely: 'Med vänliga hälsningar,',
    orgNo: 'Org.nr:',
    registeredOffice: 'Säte:',
    vat: 'VAT:',
    fSkatt: 'Innehar F-skattsedel',
    documentSummary: (doc: string) => `${doc.toLowerCase()}sammanfattning:`,
    subjectFrom: (doc: string, num: string, sender: string) => `${doc} ${num} från ${sender}`,
    // Resend of an emailed invoice (crm#1339)
    copySubjectPrefix: 'Kopia: ',
    copyNotice: (doc: string, num: string, sentOn: string | null) =>
      sentOn
        ? `Det här är en kopia av ${doc.toLowerCase()} ${num} som skickades ${sentOn}.`
        : `Det här är en kopia av ${doc.toLowerCase()} ${num}.`,
    // Payment confirmation (#1693)
    confirmationSubject: (num: string, sender: string) => `Betalningsbekräftelse för faktura ${num} från ${sender}`,
    confirmationHeading: (sender: string) => `Betalningsbekräftelse från ${sender}`,
    confirmationBody: (num: string) => `Tack för din betalning! Vi bekräftar att faktura ${num} är betald i sin helhet. En betalningsbekräftelse är bifogad.`,
    confirmationPaidOn: 'Betald:',
    confirmationPaidAmount: 'Betalt belopp:',
    confirmationQuestions: 'Har du frågor om betalningen? Svara direkt på det här mejlet så hjälper vi dig.',
  },
  en: {
    docInvoice: 'Invoice',
    docCreditNote: 'Credit note',
    docProforma: 'Proforma invoice',
    docQuote: 'Quote',
    docDeliveryNote: 'Delivery note',
    docOrderConfirmation: 'Order confirmation',
    htmlLang: 'en',
    documentFrom: (doc: string, sender: string) => `${doc} from ${sender}`,
    documentNumber: (doc: string) => `${doc} number:`,
    documentDate: (doc: string) => `${doc} date:`,
    dueDate: 'Due date:',
    validUntil: 'Valid until:',
    orderNumber: 'Order number:',
    orderDate: 'Order date:',
    requestedDelivery: 'Requested delivery:',
    orderSummary: 'Order summary:',
    greeting: (firstName: string) => `Hi${firstName ? ` ${firstName}` : ''},`,
    bodyCreditNote: 'Attached you will find a credit note that corrects an earlier invoice.',
    bodyInvoice: 'Thank you for your business. Attached you will find your invoice.',
    bodyQuote: (validUntil: string) => `Thank you for your interest. Attached you will find our quote. The quote is valid until ${validUntil}.`,
    questionsQuote: 'Questions about the quote? Reply directly to this email and we will help you.',
    bodyOrderConfirmation: 'Thank you for your order. Attached you will find our order confirmation.',
    questionsOrderConfirmation: 'Questions about the order? Reply directly to this email and we will help you.',
    toPay: 'Total due:',
    totalQuote: 'Total:',
    payOnline: 'Pay online',
    paymentHeading: 'Payment information',
    questions: 'Questions about the invoice? Reply directly to this email and we will help you.',
    sincerely: 'Kind regards,',
    orgNo: 'Reg. no.:',
    registeredOffice: 'Registered office:',
    vat: 'VAT:',
    // Statutory Swedish phrase: kept verbatim in both locales. F-skatt is a
    // Swedish tax-authority designation; translating it has no legal standing.
    fSkatt: 'Innehar F-skattsedel',
    documentSummary: (doc: string) => `${doc} summary:`,
    subjectFrom: (doc: string, num: string, sender: string) => `${doc} ${num} from ${sender}`,
    copySubjectPrefix: 'Copy: ',
    copyNotice: (doc: string, num: string, sentOn: string | null) =>
      sentOn
        ? `This is a copy of ${doc.toLowerCase()} ${num}, sent on ${sentOn}.`
        : `This is a copy of ${doc.toLowerCase()} ${num}.`,
    confirmationSubject: (num: string, sender: string) => `Payment confirmation for invoice ${num} from ${sender}`,
    confirmationHeading: (sender: string) => `Payment confirmation from ${sender}`,
    confirmationBody: (num: string) => `Thank you for your payment. We confirm that invoice ${num} has been paid in full. A payment confirmation is attached.`,
    confirmationPaidOn: 'Paid on:',
    confirmationPaidAmount: 'Amount paid:',
    confirmationQuestions: 'Questions about the payment? Reply directly to this email and we will help you.',
  },
} as const

/**
 * The footer's säte segment (crm#1604), the same value the PDF footer prints
 * (lib/invoices/seller-registered-office.ts). Empty when none is set.
 */
function registeredOfficeHtml(company: CompanySettings, L: (typeof LABELS)[EmailLang]): string {
  const office = sellerRegisteredOffice(company)
  return office ? ` | ${L.registeredOffice} ${escapeHtml(office)}` : ''
}

// Placeholder keys available in company-editable email texts
// (company_settings.invoice_email_texts). Rendered as a legend in the
// settings UI; kept here rather than in messages/*.json because ICU message
// syntax treats literal braces as interpolation.
export const INVOICE_EMAIL_PLACEHOLDER_KEYS = [
  'fakturanummer',
  'kundnamn',
  'förnamn',
  'företag',
  'förfallodatum',
  'belopp',
] as const

// Display strings for the settings UI's input placeholder attributes.
// subject and greeting are functions in LABELS, so their pattern form is
// hand-written here; body/signoff reference LABELS directly so they cannot
// drift from the actual defaults.
export const INVOICE_EMAIL_DEFAULT_TEXTS = {
  sv: {
    subject: 'Faktura {fakturanummer} från {företag}',
    greeting: 'Hej {förnamn},',
    body: LABELS.sv.bodyInvoice,
    signoff: LABELS.sv.sincerely,
  },
  en: {
    subject: 'Invoice {fakturanummer} from {företag}',
    greeting: 'Hi {förnamn},',
    body: LABELS.en.bodyInvoice,
    signoff: LABELS.en.sincerely,
  },
} as const

function resolveLang(customer: Customer): EmailLang {
  return customer.language === 'en' ? 'en' : 'sv'
}

// Custom texts apply ONLY to standard invoices. Credit notes, proforma, quotes,
// delivery notes and order confirmations always use the stock texts: a custom
// "Tack för ditt förtroende..." body or "Faktura..." subject would be wrong on
// those.
function isStandardInvoice(invoice: PrintedInvoice): boolean {
  const docType = invoice.document_type || 'invoice'
  return docType === 'invoice' && !invoice.credited_invoice_id
}

/**
 * Whether this email is the plain one (company_settings.invoice_email_simple):
 * greeting, message and sign-off like a letter a person wrote, with no
 * heading, summary table or payment details, since the attached PDF states
 * all of them. A standard invoice only, like the company texts.
 */
function isSimpleInvoiceEmail(data: InvoiceEmailData): boolean {
  return data.company.invoice_email_simple === true && isStandardInvoice(data.invoice)
}

function getDocumentLabel(invoice: PrintedInvoice, lang: EmailLang): string {
  const L = LABELS[lang]
  if (invoice.credited_invoice_id) return L.docCreditNote
  const docType = invoice.document_type || 'invoice'
  if (docType === 'proforma') return L.docProforma
  if (docType === 'quote') return L.docQuote
  if (docType === 'delivery_note') return L.docDeliveryNote
  if (docType === 'order_confirmation') return L.docOrderConfirmation
  return L.docInvoice
}

// A quote's expiry: valid_until is authoritative, due_date only mirrors it
// (the column is NOT NULL), so fall back to it for rows written before
// valid_until existed.
function quoteValidUntil(invoice: PrintedInvoice): string {
  return formatDate(invoice.valid_until || invoice.due_date)
}

// The message when neither this send nor the company has its own.
function stockBodyFor(invoice: PrintedInvoice, lang: EmailLang): string {
  const L = LABELS[lang]
  if (invoice.credited_invoice_id) return L.bodyCreditNote
  if (invoice.document_type === 'quote') return L.bodyQuote(quoteValidUntil(invoice))
  if (invoice.document_type === 'order_confirmation') return L.bodyOrderConfirmation
  return L.bodyInvoice
}

// The summary's rows: the document's number and date, and the date after them
// (a quote's expiry, the delivery an order asks for, else the due date). An
// order without a requested delivery has none.
function summaryRowsFor(invoice: PrintedInvoice, lang: EmailLang): {
  numberLabel: string
  dateLabel: string
  laterDate: { label: string; value: string } | null
} {
  const L = LABELS[lang]
  if (invoice.document_type === 'order_confirmation') {
    return {
      numberLabel: L.orderNumber,
      dateLabel: L.orderDate,
      laterDate: invoice.delivery_date
        ? { label: L.requestedDelivery, value: formatDate(invoice.delivery_date) }
        : null,
    }
  }
  const documentType = getDocumentLabel(invoice, lang)
  return {
    numberLabel: L.documentNumber(documentType),
    dateLabel: L.documentDate(documentType),
    laterDate: invoice.document_type === 'quote'
      ? { label: L.validUntil, value: quoteValidUntil(invoice) }
      : { label: L.dueDate, value: formatDate(invoice.due_date) },
  }
}

// Currency for the customer-facing total: explicit ISO code so a non-Swedish
// recipient reads "1 234,56 SEK" instead of the Swedish symbol "kr". Use the
// English locale for digit grouping when the email is in English so the comma
// thousands separator matches reader expectation.
export function formatCurrencyForCustomer(amount: number, currency: string, lang: EmailLang): string {
  const formatted = new Intl.NumberFormat(lang === 'en' ? 'en-US' : 'sv-SE', {
    style: 'decimal',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount)
  return `${formatted} ${currency}`
}

export interface InvoiceEmailData {
  invoice: PrintedInvoice
  customer: Customer
  company: CompanySettings
  // The Reply-To the message is sent with (resolveInvoiceReplyTo). Without
  // one the "Svara direkt på det här mejlet" line is left out: a reply would
  // land in the platform noreply sender.
  replyTo?: string | null
  /**
   * This send's own subject and message (SendInvoiceSchema email_subject /
   * email_body), typed for this document: they win over the company texts
   * and apply to every document type. Same placeholders; empty or
   * whitespace-only = none.
   */
  overrides?: { subject?: string | null; body?: string | null }
  /**
   * Set when this email sends an already emailed invoice again (crm#1339).
   * The subject is marked as a copy and the message opens by saying when the
   * original went out, so the customer does not book or pay it twice.
   * `sentAt` is the original delivery's timestamp.
   */
  copyOf?: { sentAt: string | null }
  /**
   * The company logo under the sign-off, from resolveInvoiceEmailLook
   * (./invoice-email-look.ts), which the send resolves before rendering.
   * Drawn only while company.invoice_email_show_logo is on.
   */
  logo?: MailLogo | null
}

// The copy notice of a resend, or null for an ordinary send.
function copyNoticeFor(data: InvoiceEmailData, lang: EmailLang): string | null {
  if (!data.copyOf) return null
  const sentOn = data.copyOf.sentAt ? todayIsoStockholm(new Date(data.copyOf.sentAt)) : null
  return LABELS[lang].copyNotice(
    getDocumentLabel(data.invoice, lang),
    data.invoice.invoice_number ?? '',
    sentOn,
  )
}

function buildPlaceholderValues(data: InvoiceEmailData, lang: EmailLang): Record<string, string> {
  const { invoice, customer, company } = data
  const fullName = (customer.name || '').trim()
  return {
    fakturanummer: invoice.invoice_number ?? '',
    kundnamn: fullName,
    förnamn: customerGreetingName(customer),
    företag: getCompanyDisplayName(company),
    förfallodatum: formatDate(invoice.due_date),
    belopp: formatCurrencyForCustomer(getAmountToPay(invoice, company).toPay, invoice.currency, lang),
  }
}

interface ResolvedCustomTexts {
  subject?: string
  greeting?: string
  body?: string
  signoff?: string
}

// Resolves the custom email texts for one language: this send's own
// subject and body first (data.overrides), then the ones saved on the
// document (invoices.email_subject / email_body), then the company's texts.
// A field the send names blank is the company's text, not the saved one.
// Per-field fallback: missing / non-string / whitespace-only values return
// undefined and the caller uses the stock text. Returns RAW substituted
// strings: escaping is the caller's job per output variant (HTML vs text vs
// subject). Defensive typeof checks: rows can be written outside Zod
// (scripts, SQL).
function resolveCustomTexts(data: InvoiceEmailData, lang: EmailLang): ResolvedCustomTexts {
  const values = buildPlaceholderValues(data, lang)
  const pick = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() !== '' ? applyPlaceholders(v.trim(), values) : undefined
  const texts = isStandardInvoice(data.invoice) ? data.company.invoice_email_texts : undefined
  const langTexts = texts && typeof texts === 'object' ? texts[lang] : undefined
  const companyTexts: InvoiceEmailTextOverrides =
    langTexts && typeof langTexts === 'object' ? langTexts : {}
  return {
    subject: pick(data.overrides?.subject ?? data.invoice.email_subject) ?? pick(companyTexts.subject),
    greeting: pick(companyTexts.greeting),
    body: pick(data.overrides?.body ?? data.invoice.email_body) ?? pick(companyTexts.body),
    signoff: pick(companyTexts.signoff),
  }
}

/**
 * The subject and message this email would use, as text a person edits:
 * this send's own text, else the text saved on the document, else the
 * company's text (a standard faktura only), else the stock text, with the
 * placeholders ({fakturanummer}, {belopp}, ...) left in. The invoice editor's
 * "Redigera text för den här fakturan" starts from these, so an edited
 * subject still gets the number the send allocates, not the number the
 * preview predicted.
 */
export function invoiceEmailEditableTexts(data: InvoiceEmailData): { subject: string; body: string } {
  const { invoice, customer } = data
  const lang = resolveLang(customer)
  const L = LABELS[lang]
  const raw = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
  const texts = isStandardInvoice(invoice) ? data.company.invoice_email_texts : undefined
  const langTexts = texts && typeof texts === 'object' ? texts[lang] : undefined
  const companyTexts: InvoiceEmailTextOverrides =
    langTexts && typeof langTexts === 'object' ? langTexts : {}
  return {
    subject:
      raw(data.overrides?.subject ?? invoice.email_subject)
      ?? raw(companyTexts.subject)
      ?? L.subjectFrom(getDocumentLabel(invoice, lang), '{fakturanummer}', '{företag}'),
    body:
      raw(data.overrides?.body ?? invoice.email_body)
      ?? raw(companyTexts.body)
      ?? stockBodyFor(invoice, lang),
  }
}

/**
 * The message this email carries, as the customer reads it: the text
 * invoiceEmailEditableTexts gives for editing, with its placeholders filled
 * in. The send dialog shows it under the subject before the send.
 */
export function invoiceEmailMessage(data: InvoiceEmailData): string {
  const lang = resolveLang(data.customer)
  return applyPlaceholders(invoiceEmailEditableTexts(data).body, buildPlaceholderValues(data, lang))
}

// Minimal hex validator: guards against branding values that bypass the
// settings UI and could inject CSS via crafted strings. Anything malformed
// falls back to the legacy default.
function safeBrandingColor(value: string | null | undefined, fallback: string): string {
  if (!value) return fallback
  return /^#[0-9A-Fa-f]{6}$/.test(value) ? value : fallback
}

export interface InvoiceEmailPaymentRow {
  label: string
  value: string
  emphasis?: boolean
}

/**
 * The payment rows of the invoice email and the reminder email: the PDF
 * payment box's rows (lib/invoices/payment-rows.ts, same order, same budget,
 * same labels), so the customer never sees one instruction in the email and
 * another on the faktura. The last row is the reference the customer copies
 * into the bank: the OCR reference exactly when the PDF prints one, else the
 * invoice number as a plain message. The payment link is left out here: the
 * invoice email shows it as its own "Betala online" button and line. An
 * Autogiro invoice has the payer number as its one row (see autogiroNotice).
 */
export function invoiceEmailPaymentRows(
  company: CompanySettings,
  invoice: PrintedInvoice,
  lang: EmailLang,
): InvoiceEmailPaymentRow[] {
  return buildInvoicePaymentRows({ company, invoice, lang })
    .filter((row) => row.key !== 'payment_link')
    .map(({ label, value, emphasis }) => (emphasis ? { label, value, emphasis } : { label, value }))
}

/**
 * The Autogiro heading and sentence for an invoice Bankgirot debits, as the
 * PDF prints them, or null when the customer pays it (or the document asks
 * for no payment). It replaces the payment heading and the pay-online link:
 * the email never also asks the customer to pay by hand.
 */
function autogiroNotice(invoice: PrintedInvoice, lang: EmailLang, hidePayment: boolean): { heading: string; notice: string } | null {
  if (hidePayment || !invoiceAutogiroPayerNumber(invoice)) return null
  return INVOICE_AUTOGIRO_TEXT[lang]
}

// The pay-online button of both layouts.
function payOnlineButtonHtml(url: string, color: string, label: string): string {
  return `<a href="${escapeHtml(url)}" style="display: inline-block; background: ${color}; color: #ffffff; text-decoration: none; padding: 12px 32px; border-radius: 6px; font-size: 16px; font-weight: 600;">
        ${label}
      </a>`
}

/**
 * Whether the company's own sign-off already names the company (typed, or
 * through {företag}), as a whole word or phrase in any case: then the name
 * line the template adds under the sign-off would say it twice, so it is
 * left out. The name inside an address (info@name.se, www.name.se) does not
 * count. The stock sign-off never names it.
 */
function signoffNamesCompany(signoff: string | undefined, company: CompanySettings): boolean {
  const name = getCompanyDisplayName(company).replace(/\s+/g, ' ')
  if (signoff === undefined || !name) return false
  const phrase = name.normalize('NFC').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')
  return new RegExp(`(?<![\\p{L}\\p{N}@.])${phrase}(?![\\p{L}\\p{N}@]|\\.[\\p{L}\\p{N}])`, 'iu').test(signoff.normalize('NFC'))
}

// The logo under the sign-off (InvoiceEmailData.logo), at the size it was
// fitted to, or null when the company has it off or has none to show.
function signoffLogoHtml(data: InvoiceEmailData): string | null {
  const logo = data.company.invoice_email_show_logo === true ? data.logo : null
  if (!logo) return null
  return `<img src="${escapeHtml(logo.src)}" width="${logo.width}" height="${logo.height}" alt="${escapeHtml(getCompanyDisplayName(data.company))}" style="display: block; width: ${logo.width}px; height: ${logo.height}px; border: 0; outline: none; text-decoration: none;">`
}

// The VAT number the email's identity line states: the one the PDF prints
// (sellerVatNumber). None on an order confirmation, whose PDF leaves it out
// too (pdf-template.tsx).
function identityVatNumber({ company, invoice }: Pick<InvoiceEmailData, 'company' | 'invoice'>): string | null {
  return invoice.document_type === 'order_confirmation' ? null : sellerVatNumber(company, invoice)
}

// The seller's identity line at the foot of the invoice email.
function sellerIdentityHtml(company: CompanySettings, orgNumber: string, L: (typeof LABELS)[EmailLang], vatNumber: string | null): string {
  return `${L.orgNo} ${orgNumber}${registeredOfficeHtml(company, L)}
        ${vatNumber ? ` | ${L.vat} ${vatNumber}` : ''}
        ${company.f_skatt ? ` | ${L.fSkatt}` : ''}`
}

/**
 * The plain invoice email (isSimpleInvoiceEmail). One font, one size, one
 * colour, left-aligned with even spacing. Arial, since every mail client has
 * it.
 */
function simpleInvoiceEmailHtml(data: InvoiceEmailData): string {
  const { invoice, customer } = data
  const company = companyWithInvoicePaymentAccount(data.company, invoice.currency, invoice.payment_details ?? null)
  const orgNumber = sellerOrgNumber(company, customer, invoice)
  const lang = resolveLang(customer)
  const L = LABELS[lang]
  const custom = resolveCustomTexts(data, lang)
  const copyNotice = copyNoticeFor(data, lang)
  const payLink = autogiroNotice(invoice, lang, false) ? null : invoice.payment_link_url
  const logo = signoffLogoHtml(data)
  const paragraphs = [
    userTextToHtml(custom.greeting ?? L.greeting(customerGreetingName(customer))),
    ...(copyNotice ? [escapeHtml(copyNotice)] : []),
    userTextToHtml(custom.body ?? L.bodyInvoice),
    ...(payLink
      ? [payOnlineButtonHtml(payLink, safeBrandingColor(company.invoice_primary_color, '#111111'), L.payOnline)]
      : []),
    `${userTextToHtml(custom.signoff ?? L.sincerely)}${
      signoffNamesCompany(custom.signoff, company) ? '' : `<br>${escapeHtml(getCompanyDisplayName(company))}`
    }`,
    ...(logo ? [logo] : []),
    ...(orgNumber ? [sellerIdentityHtml(company, orgNumber, L, identityVatNumber(data))] : []),
  ]

  return `
<!DOCTYPE html>
<html lang="${L.htmlLang}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${L.docInvoice} ${escapeHtml(invoice.invoice_number ?? '')}</title>
</head>
<body style="margin: 0; padding: 16px; font-family: Arial, Helvetica, sans-serif; font-size: 15px; line-height: 1.5; color: #222222;">
  ${paragraphs.map((html) => `<p style="margin: 0 0 16px 0;">${html}</p>`).join('\n  ')}
</body>
</html>
`
}

/**
 * Generate HTML email for sending an invoice
 */
export function generateInvoiceEmailHtml(data: InvoiceEmailData): string {
  if (isSimpleInvoiceEmail(data)) return simpleInvoiceEmailHtml(data)

  const { invoice, customer } = data
  const company = companyWithInvoicePaymentAccount(data.company, invoice.currency, invoice.payment_details ?? null)

  const orgNumber = sellerOrgNumber(company, customer, invoice)
  const lang = resolveLang(customer)
  const L = LABELS[lang]
  const documentType = getDocumentLabel(invoice, lang)
  const isCreditNote = !!invoice.credited_invoice_id
  const docType = invoice.document_type || 'invoice'
  const isDeliveryNote = docType === 'delivery_note'
  const isProforma = docType === 'proforma'
  // A quote (offert) is never a payment request: no payment details, no
  // pay-online button; its expiry replaces the due date.
  const isQuote = docType === 'quote'
  // An order confirmation is no payment request either.
  const isOrderConfirmation = docType === 'order_confirmation'
  const hidePayment = isCreditNote || isDeliveryNote || isProforma || isQuote || isOrderConfirmation
  const autogiro = autogiroNotice(invoice, lang, hidePayment)
  const firstName = customerGreetingName(customer)
  const custom = resolveCustomTexts(data, lang)
  const copyNotice = copyNoticeFor(data, lang)
  const stockBody = stockBodyFor(invoice, lang)
  const summary = summaryRowsFor(invoice, lang)
  const logo = signoffLogoHtml(data)

  // Primary color drives the heading accent and the highlighted total. The
  // accent is sanitized to a strict hex pattern: anything else falls back
  // to the legacy dark neutral. Credit notes intentionally use the success
  // green for the total regardless of branding, because the customer's brain
  // is wired to expect "money coming back = green".
  const primaryColor = safeBrandingColor(company.invoice_primary_color, '#111111')

  return `
<!DOCTYPE html>
<html lang="${L.htmlLang}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${documentType} ${invoice.invoice_number}</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; color: #333;">
  <div style="max-width: 600px; margin: 0 auto; padding: 40px 20px;">
    <!-- Header -->
    <div style="margin-bottom: 30px; border-bottom: 2px solid ${primaryColor}; padding-bottom: 16px;">
      <h1 style="margin: 0 0 10px 0; font-size: 24px; font-weight: 600; color: ${primaryColor};">
        ${L.documentFrom(documentType, getCompanyDisplayName(company))}
      </h1>
      <p style="margin: 0; color: #666; font-size: 14px;">
        ${summary.numberLabel} ${invoice.invoice_number}
      </p>
    </div>

    <!-- Greeting -->
    <div style="margin-bottom: 30px;">
      <p style="margin: 0 0 15px 0;">
        ${custom.greeting !== undefined ? userTextToHtml(custom.greeting) : escapeHtml(L.greeting(firstName))}
      </p>${copyNotice ? `
      <p style="margin: 0 0 15px 0;">${escapeHtml(copyNotice)}</p>` : ''}
      <p style="margin: 0;">
        ${custom.body !== undefined ? userTextToHtml(custom.body) : stockBody}
      </p>
    </div>

    <!-- Summary Box -->
    <div style="background: #f8f9fa; border-radius: 8px; padding: 25px; margin-bottom: 30px;">
      <table style="width: 100%; border-collapse: collapse;">
        <tr>
          <td style="padding: 8px 0; color: #666; font-size: 14px;">${summary.numberLabel}</td>
          <td style="padding: 8px 0; text-align: right; font-weight: 500;">${invoice.invoice_number}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; color: #666; font-size: 14px;">${summary.dateLabel}</td>
          <td style="padding: 8px 0; text-align: right;">${formatDate(invoice.invoice_date)}</td>
        </tr>${summary.laterDate ? `
        <tr>
          <td style="padding: 8px 0; color: #666; font-size: 14px;">${summary.laterDate.label}</td>
          <td style="padding: 8px 0; text-align: right; font-weight: 500; color: ${isCreditNote || isQuote || isOrderConfirmation ? '#333' : '#e11d48'};">
            ${summary.laterDate.value}
          </td>
        </tr>` : ''}
        <tr>
          <td colspan="2" style="padding: 15px 0 8px 0; border-top: 1px solid #e5e7eb;"></td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 18px; font-weight: 600;">${isQuote || isOrderConfirmation ? L.totalQuote : L.toPay}</td>
          <td style="padding: 8px 0; text-align: right; font-size: 18px; font-weight: 600; color: ${isCreditNote ? '#059669' : primaryColor};">
            ${formatCurrencyForCustomer(getAmountToPay(invoice, company).toPay, invoice.currency, lang)}
          </td>
        </tr>
      </table>
    </div>

    <!-- Pay-online button: only when the user pasted a payment link on this
         invoice. The URL is schema-validated (https-only) but still escaped
         for the attribute context: a URL may legally contain quotes. -->
    ${!hidePayment && !autogiro && invoice.payment_link_url ? `
    <div style="margin-bottom: 30px; text-align: center;">
      ${payOnlineButtonHtml(invoice.payment_link_url, primaryColor, L.payOnline)}
    </div>
    ` : ''}

    <!-- Payment Details: mirrors the PDF payment box row for row. -->
    ${!hidePayment ? `
    <div style="margin-bottom: 30px;">
      <h2 style="margin: 0 0 15px 0; font-size: 16px; font-weight: 600; color: ${primaryColor};">
        ${autogiro ? autogiro.heading : L.paymentHeading}
      </h2>${autogiro ? `
      <p style="margin: 0 0 10px 0;">${escapeHtml(autogiro.notice)}</p>` : ''}
      <table style="width: 100%; border-collapse: collapse;">
        ${invoiceEmailPaymentRows(company, invoice, lang).map((row) => `
        <tr>
          <td style="padding: 6px 0; color: #666; font-size: 14px; width: 140px;">${row.label}</td>
          <td style="padding: 6px 0;${row.emphasis ? ' font-weight: 500;' : ''}">${escapeHtml(row.value)}</td>
        </tr>
        `).join('')}
      </table>
    </div>
    ` : ''}

    <!-- Footer -->
    <div style="margin-top: 30px; padding-top: 20px; border-top: 1px solid #e5e7eb;">
      ${data.replyTo ? `
      <p style="margin: 0 0 10px 0; color: #666; font-size: 14px;">
        ${isQuote ? L.questionsQuote : isOrderConfirmation ? L.questionsOrderConfirmation : L.questions}
      </p>
      ` : ''}
      <p style="margin: 0; color: #666; font-size: 14px;">
        ${custom.signoff !== undefined ? userTextToHtml(custom.signoff) : L.sincerely}${signoffNamesCompany(custom.signoff, company) ? '' : `<br>
        <strong style="color: ${primaryColor};">${escapeHtml(getCompanyDisplayName(company))}</strong>`}
      </p>${logo ? `
      <div style="margin: 12px 0 0 0;">${logo}</div>` : ''}
      ${orgNumber ? `
      <p style="margin: 10px 0 0 0; color: #999; font-size: 12px;">
        ${sellerIdentityHtml(company, orgNumber, L, identityVatNumber(data))}
      </p>
      ` : ''}
    </div>
  </div>
</body>
</html>
`
}

function sellerIdentityText(company: CompanySettings, orgNumber: string, L: (typeof LABELS)[EmailLang], vatNumber: string | null): string {
  let text = `${L.orgNo} ${orgNumber}`
  const office = sellerRegisteredOffice(company)
  if (office) text += ` | ${L.registeredOffice} ${office}`
  if (vatNumber) text += ` | ${L.vat} ${vatNumber}`
  if (company.f_skatt) text += ` | ${L.fSkatt}`
  return text
}

// The plain text part of simpleInvoiceEmailHtml: the same paragraphs.
function simpleInvoiceEmailText(data: InvoiceEmailData): string {
  const { invoice, customer } = data
  const company = companyWithInvoicePaymentAccount(data.company, invoice.currency, invoice.payment_details ?? null)
  const orgNumber = sellerOrgNumber(company, customer, invoice)
  const lang = resolveLang(customer)
  const L = LABELS[lang]
  const custom = resolveCustomTexts(data, lang)
  const copyNotice = copyNoticeFor(data, lang)
  const payLink = autogiroNotice(invoice, lang, false) ? null : invoice.payment_link_url
  return [
    custom.greeting ?? L.greeting(customerGreetingName(customer)),
    ...(copyNotice ? [copyNotice] : []),
    custom.body ?? L.bodyInvoice,
    ...(payLink ? [`${L.payOnline}: ${payLink}`] : []),
    signoffNamesCompany(custom.signoff, company)
      ? (custom.signoff ?? L.sincerely)
      : `${custom.signoff ?? L.sincerely}\n${getCompanyDisplayName(company)}`,
    ...(orgNumber ? [sellerIdentityText(company, orgNumber, L, identityVatNumber(data))] : []),
  ].join('\n\n') + '\n'
}

/**
 * Generate plain text email for sending an invoice
 */
export function generateInvoiceEmailText(data: InvoiceEmailData): string {
  if (isSimpleInvoiceEmail(data)) return simpleInvoiceEmailText(data)

  const { invoice, customer } = data
  const company = companyWithInvoicePaymentAccount(data.company, invoice.currency, invoice.payment_details ?? null)

  const orgNumber = sellerOrgNumber(company, customer, invoice)
  const lang = resolveLang(customer)
  const L = LABELS[lang]
  const documentType = getDocumentLabel(invoice, lang)
  const isCreditNote = !!invoice.credited_invoice_id
  const docType = invoice.document_type || 'invoice'
  const isDeliveryNote = docType === 'delivery_note'
  const isProforma = docType === 'proforma'
  const isQuote = docType === 'quote'
  // An order confirmation is no payment request either.
  const isOrderConfirmation = docType === 'order_confirmation'
  const hidePayment = isCreditNote || isDeliveryNote || isProforma || isQuote || isOrderConfirmation
  const autogiro = autogiroNotice(invoice, lang, hidePayment)
  const firstName = customerGreetingName(customer)
  const custom = resolveCustomTexts(data, lang)
  const copyNotice = copyNoticeFor(data, lang)
  const stockBody = stockBodyFor(invoice, lang)
  const summary = summaryRowsFor(invoice, lang)

  let text = `${L.documentFrom(documentType, getCompanyDisplayName(company))}\n`
  text += `${summary.numberLabel} ${invoice.invoice_number}\n\n`

  text += `${custom.greeting ?? L.greeting(firstName)}\n\n`

  if (copyNotice) text += `${copyNotice}\n\n`

  text += `${custom.body ?? stockBody}\n\n`

  text += `${isOrderConfirmation ? L.orderSummary : L.documentSummary(documentType)}\n`
  text += `---\n`
  text += `${summary.numberLabel} ${invoice.invoice_number}\n`
  text += `${summary.dateLabel} ${formatDate(invoice.invoice_date)}\n`
  if (summary.laterDate) text += `${summary.laterDate.label} ${summary.laterDate.value}\n`
  text += `${isQuote || isOrderConfirmation ? L.totalQuote : L.toPay} ${formatCurrencyForCustomer(getAmountToPay(invoice, company).toPay, invoice.currency, lang)}\n`
  text += `---\n\n`

  if (!hidePayment) {
    text += `${autogiro ? autogiro.heading : L.paymentHeading}:\n`
    if (autogiro) text += `${autogiro.notice}\n`
    else if (invoice.payment_link_url) text += `${L.payOnline}: ${invoice.payment_link_url}\n`
    for (const row of invoiceEmailPaymentRows(company, invoice, lang)) text += `${row.label} ${row.value}\n`
    text += `\n`
  }

  if (data.replyTo) {
    text += `${isQuote ? L.questionsQuote : isOrderConfirmation ? L.questionsOrderConfirmation : L.questions}\n\n`
  }
  text += `${custom.signoff ?? L.sincerely}\n`
  if (!signoffNamesCompany(custom.signoff, company)) text += `${getCompanyDisplayName(company)}\n`

  if (orgNumber) {
    text += `\n${sellerIdentityText(company, orgNumber, L, identityVatNumber(data))}\n`
  }

  return text
}

/**
 * Generate email subject for an invoice
 */
export function generateInvoiceEmailSubject(data: InvoiceEmailData): string {
  const { invoice, customer, company } = data
  const lang = resolveLang(customer)
  const L = LABELS[lang]

  // A resend keeps the subject the invoice is sent with and marks it a copy.
  const prefix = data.copyOf ? L.copySubjectPrefix : ''

  // Sanitization runs after substitution, so a pathological placeholder
  // value containing a newline is also flattened to a single header line.
  const custom = resolveCustomTexts(data, lang)
  if (custom.subject !== undefined) return sanitizeSubjectLine(`${prefix}${custom.subject}`)

  const documentType = getDocumentLabel(invoice, lang)
  return `${prefix}${L.subjectFrom(documentType, invoice.invoice_number ?? '', getCompanyDisplayName(company))}`
}

// ---------------------------------------------------------------------------
// Payment confirmation (#1693)
//
// Sent on request for a paid faktura, with the BETALD re-render attached. It
// is not an invoice send: no custom invoice texts apply, no payment details
// are listed (nothing is due), and nothing here touches delivery history.
// ---------------------------------------------------------------------------

/** The confirmation's data: the invoice with its payments' öre read (withPaymentOre), as the attached PDF has it. */
export type PaymentConfirmationEmailData = InvoiceEmailData & { invoice: { payment_ore: number } }

function paidAmountForCustomer(invoice: PaymentConfirmationEmailData['invoice'], company: CompanySettings): number {
  return paidByCustomer(invoice, getAmountToPay(invoice, company).toPay)
}

function paidDateForCustomer(invoice: PrintedInvoice): string | null {
  return invoice.paid_at ? formatDate(invoice.paid_at) : null
}

export function generatePaymentConfirmationEmailSubject(data: InvoiceEmailData): string {
  const { invoice, customer, company } = data
  const L = LABELS[resolveLang(customer)]
  return sanitizeSubjectLine(
    L.confirmationSubject(invoice.invoice_number ?? '', getCompanyDisplayName(company)),
  )
}

export function generatePaymentConfirmationEmailHtml(data: PaymentConfirmationEmailData): string {
  const { invoice, customer, company } = data
  const orgNumber = sellerOrgNumber(company, customer, invoice)
  const vatNumber = identityVatNumber(data)
  const lang = resolveLang(customer)
  const L = LABELS[lang]
  const firstName = customerGreetingName(customer)
  const primaryColor = safeBrandingColor(company.invoice_primary_color, '#111111')
  const paidDate = paidDateForCustomer(invoice)
  const paidAmount = formatCurrencyForCustomer(paidAmountForCustomer(invoice, company), invoice.currency, lang)
  const invoiceNumber = escapeHtml(invoice.invoice_number ?? '')

  return `
<!DOCTYPE html>
<html lang="${L.htmlLang}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(L.confirmationSubject(invoice.invoice_number ?? '', getCompanyDisplayName(company)))}</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; color: #333;">
  <div style="max-width: 600px; margin: 0 auto; padding: 40px 20px;">
    <div style="margin-bottom: 30px; border-bottom: 2px solid ${primaryColor}; padding-bottom: 16px;">
      <h1 style="margin: 0 0 10px 0; font-size: 24px; font-weight: 600; color: ${primaryColor};">
        ${escapeHtml(L.confirmationHeading(getCompanyDisplayName(company)))}
      </h1>
      <p style="margin: 0; color: #666; font-size: 14px;">
        ${L.documentNumber(L.docInvoice)} ${invoiceNumber}
      </p>
    </div>

    <div style="margin-bottom: 30px;">
      <p style="margin: 0 0 15px 0;">${escapeHtml(L.greeting(firstName))}</p>
      <p style="margin: 0;">${escapeHtml(L.confirmationBody(invoice.invoice_number ?? ''))}</p>
    </div>

    <div style="background: #f8f9fa; border-radius: 8px; padding: 25px; margin-bottom: 30px;">
      <table style="width: 100%; border-collapse: collapse;">
        <tr>
          <td style="padding: 8px 0; color: #666; font-size: 14px;">${L.documentNumber(L.docInvoice)}</td>
          <td style="padding: 8px 0; text-align: right; font-weight: 500;">${invoiceNumber}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; color: #666; font-size: 14px;">${L.documentDate(L.docInvoice)}</td>
          <td style="padding: 8px 0; text-align: right;">${formatDate(invoice.invoice_date)}</td>
        </tr>
        ${paidDate ? `
        <tr>
          <td style="padding: 8px 0; color: #666; font-size: 14px;">${L.confirmationPaidOn}</td>
          <td style="padding: 8px 0; text-align: right;">${paidDate}</td>
        </tr>
        ` : ''}
        <tr>
          <td colspan="2" style="padding: 15px 0 8px 0; border-top: 1px solid #e5e7eb;"></td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 18px; font-weight: 600;">${L.confirmationPaidAmount}</td>
          <td style="padding: 8px 0; text-align: right; font-size: 18px; font-weight: 600; color: #059669;">
            ${paidAmount}
          </td>
        </tr>
      </table>
    </div>

    <div style="margin-top: 30px; padding-top: 20px; border-top: 1px solid #e5e7eb;">
      ${data.replyTo ? `<p style="margin: 0 0 10px 0; color: #666; font-size: 14px;">${L.confirmationQuestions}</p>` : ''}
      <p style="margin: 0; color: #666; font-size: 14px;">
        ${L.sincerely}<br>
        <strong style="color: ${primaryColor};">${escapeHtml(getCompanyDisplayName(company))}</strong>
      </p>
      ${orgNumber ? `
      <p style="margin: 10px 0 0 0; color: #999; font-size: 12px;">
        ${L.orgNo} ${escapeHtml(orgNumber)}${registeredOfficeHtml(company, L)}
        ${vatNumber ? ` | ${L.vat} ${escapeHtml(vatNumber)}` : ''}
        ${company.f_skatt ? ` | ${L.fSkatt}` : ''}
      </p>
      ` : ''}
    </div>
  </div>
</body>
</html>
`
}

export function generatePaymentConfirmationEmailText(data: PaymentConfirmationEmailData): string {
  const { invoice, customer, company } = data
  const orgNumber = sellerOrgNumber(company, customer, invoice)
  const vatNumber = identityVatNumber(data)
  const lang = resolveLang(customer)
  const L = LABELS[lang]
  const firstName = customerGreetingName(customer)
  const paidDate = paidDateForCustomer(invoice)
  const number = invoice.invoice_number ?? ''

  let text = `${L.confirmationHeading(getCompanyDisplayName(company))}\n`
  text += `${L.documentNumber(L.docInvoice)} ${number}\n\n`
  text += `${L.greeting(firstName)}\n\n`
  text += `${L.confirmationBody(number)}\n\n`
  text += `---\n`
  text += `${L.documentNumber(L.docInvoice)} ${number}\n`
  text += `${L.documentDate(L.docInvoice)} ${formatDate(invoice.invoice_date)}\n`
  if (paidDate) text += `${L.confirmationPaidOn} ${paidDate}\n`
  text += `${L.confirmationPaidAmount} ${formatCurrencyForCustomer(paidAmountForCustomer(invoice, company), invoice.currency, lang)}\n`
  text += `---\n\n`
  if (data.replyTo) text += `${L.confirmationQuestions}\n\n`
  text += `${L.sincerely}\n`
  text += `${getCompanyDisplayName(company)}\n`

  if (orgNumber) {
    text += `\n${L.orgNo} ${orgNumber}`
    const office = sellerRegisteredOffice(company)
    if (office) text += ` | ${L.registeredOffice} ${office}`
    if (vatNumber) text += ` | ${L.vat} ${vatNumber}`
    if (company.f_skatt) text += ` | ${L.fSkatt}`
    text += `\n`
  }

  return text
}
