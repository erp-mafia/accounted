/** /api/v1/companies/{companyId}/supplier-invoices/self-billing-drafts/{id}: read or delete one draft (#4105). */
import { v1OperationHandler } from '@/lib/operations/v1'
import { selfBillingDraftsDelete, selfBillingDraftsGet } from '@/lib/operations/self-billing-drafts'

export const GET = v1OperationHandler(selfBillingDraftsGet)
export const DELETE = v1OperationHandler(selfBillingDraftsDelete)
