import type { SupabaseClient } from '@supabase/supabase-js'
import { likeSkattekontoOcr, mayCarrySkattekontoOcr } from '@/lib/bookkeeping/skatteverket-payment'
import { companyRedovisare } from '@/lib/company/org-number'
import { FilingIdentityError } from '@/lib/invariants/org-number'
import { ocrOfRedovisare, readReportedOcr } from '@/lib/skatteverket/skattekonto-ocr'

/**
 * The OCR of the company's own skattekonto, to know a payment to it by: the one
 * Skatteverket reported with the synced saldo, else the one derived from the
 * company's number, as a payment made here carries it (resolveSkattekontoOcr).
 * A reported number without the thirteen digits of a skattekonto OCR names no
 * payment: as short as it may be, it would be found in the text of other rows.
 * Null for a company with no number, or one that does not fit its legal form.
 * Throws when a read fails: not knowing is not "no OCR".
 */
export async function companySkattekontoOcr(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  const reported = await readReportedOcr(supabase, companyId)
  if (reported && likeSkattekontoOcr(reported)) return reported
  try {
    const redovisare = await companyRedovisare(supabase, companyId)
    return redovisare && ocrOfRedovisare(redovisare)
  } catch (err) {
    if (err instanceof FilingIdentityError) return null
    throw err
  }
}

/**
 * What isSkatteverketPayment has to know about the company to judge `rows`: its
 * own OCR, read only when a row holds a number that could be one and nothing
 * else says what it pays. Null, with no read, for every other set of rows.
 * `known` is the answer a caller already has for these rows, or for more rows
 * that hold them, and is handed back as it is.
 */
export async function ownSkattekontoOcrFor(
  supabase: SupabaseClient,
  companyId: string,
  rows: ReadonlyArray<Parameters<typeof mayCarrySkattekontoOcr>[0]>,
  known?: string | null,
): Promise<string | null> {
  if (known !== undefined) return known
  return rows.some(mayCarrySkattekontoOcr) ? companySkattekontoOcr(supabase, companyId) : null
}
