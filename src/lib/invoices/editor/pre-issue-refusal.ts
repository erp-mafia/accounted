import { issueBooksDocument } from '@/lib/bookkeeping/booking-mode'
import { issuable } from '@/lib/invoices/issuable'
import type { CompanySettings, FiscalPeriod, Invoice, InvoiceDocumentType } from '@/types'
import { invoiceDateLock, type InvoiceDateLock } from './details'

/**
 * What stops a send before a number is spent: the checks a confirm runs
 * before it creates the faktura it then sends, in the invoice editor
 * (prepareConfirm) and on the invoice page's send of an unnumbered draft
 * (SendInvoiceDialog). The send would refuse each of these after the create
 * had numbered the invoice, so they are asked first, in this order:
 *
 *  1. the invoice date in a locked or closed period, where the send books on
 *     it (the database refuses the verifikat);
 *  2. the company's settings not loaded, so the rules below cannot be read;
 *  3. the issue step's own refusal (lib/invoices/issuable.ts): the seller's
 *     VAT number, the parties' names and addresses, and on a saved draft the
 *     payment details.
 */

export type PreIssueRefusal =
  | { kind: 'date_lock'; lock: InvoiceDateLock }
  | { kind: 'settings_unknown' }
  | { kind: 'refused'; code: string }

export interface PreIssueInput {
  documentType: InvoiceDocumentType
  /** The lock the invoice date meets, read only where the send books on it; null otherwise. */
  dateLock: InvoiceDateLock | null
  /** The company's settings have not loaded. */
  settingsUnknown: boolean
  /** The issue step's refusal code for this document, null when it issues. */
  refusalCode: string | null
}

export function preIssueRefusal(input: PreIssueInput): PreIssueRefusal | null {
  if (input.dateLock && input.documentType === 'invoice') return { kind: 'date_lock', lock: input.dateLock }
  if (input.settingsUnknown) return { kind: 'settings_unknown' }
  if (input.refusalCode) return { kind: 'refused', code: input.refusalCode }
  return null
}

/**
 * The same checks for a saved draft, read off the invoice row: the invoice
 * page asks them before its send dialog creates the invoice and before a
 * Peppol, Kivra or Billo send started from its split button, all of which
 * number the draft. The date lock counts only where the send books on the
 * invoice date (issueBooksDocument); the issue step's answer is issuable.
 */
export function savedDraftPreIssueRefusal(input: {
  invoice: Parameters<typeof issuable>[0] & Pick<Invoice, 'invoice_date'>
  settings: CompanySettings | null | undefined
  periods: ReadonlyArray<Pick<FiscalPeriod, 'period_start' | 'period_end' | 'is_closed' | 'locked_at'>>
}): PreIssueRefusal | null {
  const { invoice, settings, periods } = input
  return preIssueRefusal({
    documentType: invoice.document_type ?? 'invoice',
    dateLock:
      settings && issueBooksDocument(invoice, settings)
        ? invoiceDateLock({ date: invoice.invoice_date, lockedThrough: settings.bookkeeping_locked_through, periods })
        : null,
    settingsUnknown: !settings,
    refusalCode: settings ? (issuable(invoice, settings)?.code ?? null) : null,
  })
}

/** The refusal as a person reads it: a title, the sentence under it, and the way to fix it where one is shown. */
export interface PreIssueRefusalText {
  title: string
  message: string
  /** With a fix asked for: the invoice date (its editor) or the company's VAT number (Moms och skatt). */
  fix?: 'date' | 'seller_vat'
}

/** The translators the text is read through. */
export interface PreIssueRefusalWords {
  /** The invoice_editor_shell namespace. */
  shell: (key: string) => string
  /** The invoice_editor namespace. */
  editor: (key: string) => string
  /** A structured error code as getErrorMessage words it. */
  code: (code: string) => string
}

/**
 * The editor's sentences for a refusal: a date lock as its status line says
 * it, unloaded settings as its toast does, an issue refusal by its code,
 * each under "Fakturan kan inte skickas än" where the editor puts that title.
 * `withFix` (a place that can show a link beside the sentence): the date lock
 * and the missing VAT number name their fix, and the VAT number is said in
 * the status line's short sentence, as the editor says it beside its link.
 */
export function preIssueRefusalText(
  refusal: PreIssueRefusal,
  words: PreIssueRefusalWords,
  options: { withFix?: boolean } = {},
): PreIssueRefusalText {
  const withFix = options.withFix === true
  if (refusal.kind === 'date_lock') {
    return {
      title: words.shell('toast_cannot_send_title'),
      message: words.shell(`status_date_${refusal.lock}`),
      ...(withFix ? { fix: 'date' as const } : {}),
    }
  }
  if (refusal.kind === 'settings_unknown') {
    return { title: words.editor('review_company_missing_title'), message: words.editor('review_company_missing_description') }
  }
  if (withFix && refusal.code === 'INVOICE_SEND_VAT_NUMBER_MISSING') {
    return { title: words.shell('toast_cannot_send_title'), message: words.shell('status_seller_vat_missing'), fix: 'seller_vat' }
  }
  return { title: words.shell('toast_cannot_send_title'), message: words.code(refusal.code) }
}
