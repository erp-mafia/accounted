import { getBranding } from '@/lib/branding/service'
import { attestMailHtml, attestMailList, attestMailParagraph, escapeHtml } from '@/lib/email/attest-mail-layout'
import { formatCurrency } from '@/lib/utils'

/** The template's name, as the send log speaks of it. */
export const ATTEST_ACCOUNT_TEMPLATE = 'supplier_invoice_attest_account'

export interface AttestAccountEmailInvoice {
  supplierName: string
  /** The supplier's invoice number, or null (the ankomstnummer is shown instead). */
  invoiceNumber: string | null
  arrivalNumber: number
  total: number
  currency: string
  /** The accounts the cost was on when the recipient attested, and is on now. */
  from: string[]
  to: string[]
}

export interface AttestAccountEmailData {
  companyName: string
  invoices: AttestAccountEmailInvoice[]
  /** The invoice, or the supplier invoice list for several. */
  url: string
  /** Brand override (WL-13): the app name of the company's brand. Absent = platform default. */
  appName?: string
}

const BODY = 'Kontot har ändrats efter din attest. Attesten gäller fortfarande.'

const accounts = (list: readonly string[]) => new Intl.ListFormat('sv-SE', { type: 'conjunction' }).format(list)

function invoiceLine(invoice: AttestAccountEmailInvoice): string {
  const label = invoice.invoiceNumber ? `faktura ${invoice.invoiceNumber}` : `ankomstnummer ${invoice.arrivalNumber}`
  return `${invoice.supplierName}, ${label}, ${formatCurrency(invoice.total, invoice.currency)}: från ${accounts(invoice.from)} till ${accounts(invoice.to)}`
}

export function generateAttestAccountEmailSubject(data: AttestAccountEmailData): string {
  const only = data.invoices.length === 1 ? data.invoices[0] : undefined
  return only ? `Nytt konto på ${only.supplierName} ${formatCurrency(only.total, only.currency)}` : `Nytt konto på ${data.invoices.length} fakturor du attesterat`
}

const buttonLabel = (data: AttestAccountEmailData) => (data.invoices.length === 1 ? 'Öppna fakturan' : 'Öppna leverantörsfakturorna')

const footer = (data: AttestAccountEmailData, appName: string) =>
  `Du får mejlet för att du attesterade i ${data.companyName}. Står du i ett annat bolag i ${appName}, byt till ${data.companyName} först.`

/**
 * To an attester whose yes stands: the cost has been moved to another account
 * since. Told once per change. Swedish only, like the other attest mails.
 */
export function generateAttestAccountEmailHtml(data: AttestAccountEmailData): string {
  const appName = data.appName ?? getBranding().appName
  return attestMailHtml({
    title: generateAttestAccountEmailSubject(data),
    bodyHtml: `${attestMailParagraph(BODY)}
      ${attestMailList(data.invoices.map((i) => escapeHtml(invoiceLine(i))))}`,
    button: { label: buttonLabel(data), url: data.url },
    footer: footer(data, appName),
    appName,
  })
}

export function generateAttestAccountEmailText(data: AttestAccountEmailData): string {
  const appName = data.appName ?? getBranding().appName
  return [BODY, '', ...data.invoices.map((i) => `- ${invoiceLine(i)}`), '', `${buttonLabel(data)}: ${data.url}`, '', footer(data, appName)].join('\n')
}
