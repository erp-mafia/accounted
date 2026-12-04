/**
 * DELETE /api/v1/companies/{companyId}/invoices/{id}/attachments/{documentId}:
 * take one file off a draft before it is sent (operation
 * invoices.attachments.detach, scope invoices:draft). Only the attachment
 * goes; the document stays in the archive.
 *
 * Contract, docs and rules live in src/lib/operations/invoice-attachments.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { invoicesAttachmentsDetach } from '@/lib/operations/invoice-attachments'

export const DELETE = v1OperationHandler(invoicesAttachmentsDetach)
