/**
 * GET /api/v1/companies/{companyId}/invoices/{id}/attachments: the files
 * emailed with the invoice after its PDF (operation invoices.attachments.list).
 * POST: attach archived documents to a draft (operation
 * invoices.attachments.attach, scope invoices:draft); ?dry_run=true answers
 * the set the draft would carry.
 *
 * Contract, docs and rules live in src/lib/operations/invoice-attachments.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { invoicesAttachmentsAttach, invoicesAttachmentsList } from '@/lib/operations/invoice-attachments'

export const GET = v1OperationHandler(invoicesAttachmentsList)
export const POST = v1OperationHandler(invoicesAttachmentsAttach)
