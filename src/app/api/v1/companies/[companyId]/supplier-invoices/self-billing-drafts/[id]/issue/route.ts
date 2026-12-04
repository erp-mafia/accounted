/** POST /api/v1/companies/{companyId}/supplier-invoices/self-billing-drafts/{id}/issue: issue a draft (#4105). */
import { v1OperationHandler } from '@/lib/operations/v1'
import { selfBillingDraftsIssue } from '@/lib/operations/self-billing-drafts'

export const POST = v1OperationHandler(selfBillingDraftsIssue)
