import type { SupabaseClient } from '@supabase/supabase-js'
import { receivedFileType } from '@/lib/core/documents/file-type'
import { extractInvoiceFields, fetchOwnCompanyIdentity } from '@/lib/documents/inbox-extraction/extract-invoice-fields'
import { declaredDocumentType } from '@/lib/documents/upload-types'
import type { ReceiptReader } from '@/lib/expenses/employee-expense-reports'

/**
 * The document reading of an employee's receipt, for
 * readEmployeeExpenseReceipt: the reading every uploaded receipt gets
 * (extractInvoiceFields), metered to the company. Null when no reading was
 * made (a file it does not take, no reading configured) or the reading
 * failed: the report then shows no figures, and the approver states them.
 */
export function receiptReaderFor(service: SupabaseClient, companyId: string): ReceiptReader {
  return async (receipt) => {
    const output = await extractInvoiceFields({
      buffer: Buffer.from(receipt.buffer),
      mimeType: receivedFileType(receipt.buffer, declaredDocumentType(receipt)),
      fileName: receipt.name,
      ownCompany: await fetchOwnCompanyIdentity(service, companyId),
    })
    return output.skipped || output.failure ? null : output.data
  }
}
