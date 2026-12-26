/**
 * The files an underlag run found no verifikat for, read back from what the
 * run keeps (document_import_run's unmatchedSamples, up to 20 of them).
 *
 * The run counted them and saved which they were, but the import page and the
 * migration tool only said the count, so whoever needed the files looked each
 * one up by hand in the previous program. Both read them through here: one
 * reader for what is stored, also by runs from before a field existed.
 *
 * In core so that the MCP server reads it without the migration extension.
 */
import type { UnresolvedRefReason } from '@/lib/documents/voucher-ref-resolver'

/** Why an attachment was counted as unmatched. */
export type UnmatchedReason =
  /** The provider names no verifikat, or none in a financial year it lists. */
  | 'no_voucher_ref'
  /** Bokio dates the entry otherwise than the verifikat the ref found. */
  | 'date_mismatch'
  | UnresolvedRefReason

const UNMATCHED_REASONS: Record<UnmatchedReason, true> = {
  no_voucher_ref: true,
  date_mismatch: true,
  no_fiscal_year: true,
  no_verifikat: true,
  only_reversed: true,
  several_posted: true,
}

/** What a run stores as `voucher` for a file whose verifikat the provider does not name. */
const UNRESOLVED_LABEL = '(unresolved)'
const SUPPLIER_INVOICE_LABEL = /^\(supplier invoice (.*)\)$/

/** The stored `voucher` of a file without a verifikat: its supplier invoice when it sits on one. */
export function unresolvedUnderlagLabel(supplierInvoiceNumber: string | undefined): string {
  return supplierInvoiceNumber === undefined ? UNRESOLVED_LABEL : `(supplier invoice ${supplierInvoiceNumber})`
}

export interface UnmatchedUnderlagFile {
  uploadId: string
  /** What the file sits on in the provider; unknown when the provider does not say. */
  kind: 'voucher' | 'supplier_invoice' | 'unknown'
  /** The verifikat's series and number, or the supplier invoice's number; '' when unknown. */
  label: string
  /** The verifikat's date (YYYY-MM-DD), or the first day of its year (dateIsYearStart); '' when not known. */
  date: string
  /**
   * Fortnox pins a file to a financial year, never to a day: the date is that
   * year's first day, and must not be shown as the verifikat's own.
   */
  dateIsYearStart: boolean
  /** Null when the provider gave none, or the run is from before it was kept. */
  fileName: string | null
  /** Null when the run is from before it was kept. */
  reason: UnmatchedReason | null
}

function nameOf(voucher: string): Pick<UnmatchedUnderlagFile, 'kind' | 'label'> {
  if (voucher === UNRESOLVED_LABEL) return { kind: 'unknown', label: '' }
  const supplierInvoice = SUPPLIER_INVOICE_LABEL.exec(voucher)
  return supplierInvoice ? { kind: 'supplier_invoice', label: supplierInvoice[1] } : { kind: 'voucher', label: voucher }
}

/** The stored samples as files to show, by date and then number, undated last; malformed ones are left out. */
export function unmatchedUnderlagFiles(provider: string, samples: unknown): UnmatchedUnderlagFile[] {
  if (!Array.isArray(samples)) return []
  return samples
    .filter((sample): sample is Record<string, unknown> & { uploadId: string; voucher: string } =>
      typeof sample?.uploadId === 'string' && typeof sample?.voucher === 'string')
    .map((sample) => ({
      uploadId: sample.uploadId,
      ...nameOf(sample.voucher),
      date: typeof sample.date === 'string' ? sample.date.slice(0, 10) : '',
      dateIsYearStart: provider === 'fortnox',
      fileName: typeof sample.fileName === 'string' && sample.fileName ? sample.fileName : null,
      reason: typeof sample.reason === 'string' && Object.hasOwn(UNMATCHED_REASONS, sample.reason)
        ? (sample.reason as UnmatchedReason)
        : null,
    }))
    .sort((a, b) => Number(!a.date) - Number(!b.date) || a.date.localeCompare(b.date) || a.label.localeCompare(b.label, 'sv', { numeric: true }))
}
