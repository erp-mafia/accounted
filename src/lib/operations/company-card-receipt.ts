/**
 * The receipt of an employee's expense report that the company's own card
 * paid for (decision_reason company_card), filed in Underlag: nobody is owed
 * anything, and the receipt is the underlag of the card purchase. Underlag
 * is where a receipt meets its bank row, so it goes there as any receipt
 * does, with what was read off it and the card said as the way it was paid,
 * and the bank rows are searched for the purchase
 * (proposeBankMatchForInboxItem).
 *
 * Asked after the decision, on the deciding member's own session (the
 * service client only records the reading on the document, a system write),
 * and safe to ask again: a repeat of the decision files what a lost
 * connection left unfiled. A receipt
 * that has its place already (an item on the document, a verifikat, or a
 * copy of the same bytes that has either) gets no second one. A filing that
 * fails never undoes the decision: the receipt stays in Dokument, and the
 * answer says so.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { ARCHIVE_ONLY_STAMP } from '@/lib/documents/archive-only'
import { hasQueuedOrBookedTwin } from '@/lib/documents/queued-inbox-item'
import type { ReceiptReadingKept } from '@/lib/expenses/employee-expense-reports'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import type { InvoiceExtractionResult } from '@/types'

/** The stamp of a reading whose model was not kept (extractionStamp in lib/documents/inbox-extraction). */
const READ_WITHOUT_MODEL_NAME = 'invoice-inbox'

export type CompanyCardFiling =
  /** Filed now: the item in Underlag. */
  | { outcome: 'filed'; itemId: string }
  /** The receipt, or a copy of it, is in Underlag or on a verifikat already. */
  | { outcome: 'already_there' }
  /** Not filed: the receipt is in Dokument. */
  | { outcome: 'not_filed' }

/**
 * What the report keeps of the reading, in the shape Underlag reads: the
 * machine's reading, as it was.
 */
export function keptReadingAsExtraction(reading: ReceiptReadingKept): InvoiceExtractionResult {
  return {
    documentKind: 'receipt',
    merchantCategory: reading.merchantCategory,
    legibility: reading.legibility ?? null,
    payment: null,
    supplier: {
      name: reading.supplier.name,
      orgNumber: null,
      vatNumber: reading.supplier.vatNumber,
      address: reading.supplier.address,
      bankgiro: null,
      plusgiro: null,
      iban: null,
      bic: null,
    },
    invoice: {
      invoiceNumber: null,
      invoiceDate: reading.invoice.invoiceDate,
      dueDate: null,
      paymentReference: null,
      currency: reading.invoice.currency,
    },
    lineItems: [],
    totals: { subtotal: null, vatAmount: reading.totals.vatAmount, total: reading.totals.total },
    vatBreakdown: [],
    // What was kept of the reading carries no measure of how sure it was.
    confidence: 0,
  }
}

/** A receipt nothing was read off. */
const NOTHING_READ: ReceiptReadingKept = {
  supplier: { name: null, vatNumber: null, address: null },
  invoice: { invoiceDate: null, currency: 'SEK' },
  totals: { total: null, vatAmount: null },
  merchantCategory: null,
}

/**
 * The item's reading: the machine's, with what people said over it. The card
 * is said by the person who decided. The amount the employee stated is in
 * kronor, so it replaces the total of a receipt in kronor, or stands alone
 * where nothing was read; the moms stays as read, for whoever books it to
 * see beside the right total. A receipt in another currency keeps its own
 * figures: the bank row is found through the day's rate, and kronor under a
 * foreign currency would be another amount. Null when nothing is known.
 */
export function cardReceiptReading(reading: ReceiptReadingKept | null, statedAmountSek: number | null): InvoiceExtractionResult | null {
  if (!reading && statedAmountSek === null) return null
  const read = keptReadingAsExtraction(reading ?? NOTHING_READ)
  const stated = isLedgerCurrency(read.invoice.currency) ? statedAmountSek : null
  return {
    ...read,
    payment: { method: 'card', cardLast4: null },
    totals: { ...read.totals, total: stated ?? read.totals.total },
  }
}

/**
 * The receipt was kept out of the booking flow (archive-only) while its
 * report waited. Now it is in it, the machine's reading is recorded on the
 * document as every reading is (mirrorExtractionToDocument), so the reading
 * people book from tells what was read from what a person said. Best effort.
 */
async function recordReadingOnDocument(
  service: SupabaseClient,
  companyId: string,
  documentId: string,
  reading: ReceiptReadingKept,
  log: Pick<Logger, 'warn'>,
): Promise<void> {
  const { error } = await service
    .from('document_attachments')
    .update({
      extracted_data: keptReadingAsExtraction(reading),
      extracted_at: new Date().toISOString(),
      extraction_model: READ_WITHOUT_MODEL_NAME,
    })
    .eq('id', documentId)
    .eq('company_id', companyId)
    // Only over the archive-only stamp: a reading made since is kept.
    .eq('extraction_model', ARCHIVE_ONLY_STAMP)
  if (error) log.warn('the reading of a card receipt was not recorded on its document', { document_id: documentId, error: error.message })
}

export async function fileCompanyCardReceipt(
  supabase: SupabaseClient,
  service: SupabaseClient,
  args: { companyId: string; userId: string; reportId: string },
  log: Pick<Logger, 'warn' | 'error'>,
): Promise<CompanyCardFiling> {
  const { companyId, userId, reportId } = args
  try {
    const { data: found, error: reportError } = await supabase
      .from('employee_expense_reports')
      .select('document_id, reading, stated_amount_sek, decision_reason')
      .eq('id', reportId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (reportError) throw new Error(reportError.message)
    const report = found as {
      document_id: string | null
      reading: ReceiptReadingKept | null
      stated_amount_sek: number | string | null
      decision_reason: string | null
    } | null
    if (!report?.document_id || report.decision_reason !== 'company_card') return { outcome: 'not_filed' }

    const { data: document, error: documentError } = await supabase
      .from('document_attachments')
      .select('id, journal_entry_id, sha256_hash')
      .eq('id', report.document_id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (documentError) throw new Error(documentError.message)
    const receipt = document as { id: string; journal_entry_id: string | null; sha256_hash: string | null } | null
    if (!receipt) return { outcome: 'not_filed' }
    if (receipt.journal_entry_id) return { outcome: 'already_there' }
    const { data: items, error: itemsError } = await supabase
      .from('invoice_inbox_items')
      .select('id')
      .eq('company_id', companyId)
      .eq('document_id', receipt.id)
      .limit(1)
    if (itemsError) throw new Error(itemsError.message)
    if (((items ?? []) as unknown[]).length > 0) return { outcome: 'already_there' }
    if (await hasQueuedOrBookedTwin(supabase, companyId, receipt)) return { outcome: 'already_there' }

    const stated = report.stated_amount_sek === null ? null : roundOre(Number(report.stated_amount_sek))
    const itemReading = cardReceiptReading(report.reading, stated)
    const { data: filed, error: insertError } = await supabase
      .from('invoice_inbox_items')
      .insert({
        // The report's own id: one report files one item, also when two
        // people say the same thing at the same moment.
        id: reportId,
        company_id: companyId,
        user_id: userId,
        status: 'received',
        source: 'upload',
        // No machine's door (intake_source) is named: a person put it here, so
        // a type the archive gives it later never moves it out again
        // (putInUnderlagByAPerson, invoice-inbox route-from-arkiv.ts).
        channel_context: { employee_expense_report_id: reportId },
        document_id: receipt.id,
        kind_hint: 'receipt',
        extracted_data: itemReading,
        extraction_skipped: report.reading === null,
      })
      .select('id')
      .single()
    if (insertError?.code === '23505') return { outcome: 'already_there' }
    if (insertError || !filed) throw new Error(insertError?.message ?? 'the item was not answered')
    if (report.reading) await recordReadingOnDocument(service, companyId, receipt.id, report.reading, log)
    return { outcome: 'filed', itemId: (filed as { id: string }).id }
  } catch (err) {
    log.error('a receipt the company card paid was not filed in Underlag: it stays in Dokument', err as Error, {
      company_id: companyId,
      report_id: reportId,
    })
    return { outcome: 'not_filed' }
  }
}
