/**
 * /api/v1/companies/{companyId}/supplier-invoices/self-billing-drafts:
 * självfakturor prepared without a number (#4105). The doors are the
 * operations in lib/operations/self-billing-drafts.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { selfBillingDraftsCreate, selfBillingDraftsList } from '@/lib/operations/self-billing-drafts'

export const GET = v1OperationHandler(selfBillingDraftsList)
export const POST = v1OperationHandler(selfBillingDraftsCreate)
