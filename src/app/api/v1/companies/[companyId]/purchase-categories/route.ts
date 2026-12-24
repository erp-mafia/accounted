/**
 * GET /api/v1/companies/{companyId}/purchase-categories: the purchase
 * categories with their usual BAS accounts (operation purchase-categories.list).
 *
 * Contract, docs and rules live in src/lib/operations/purchase-categories.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { purchaseCategoriesList } from '@/lib/operations/purchase-categories'

export const GET = v1OperationHandler(purchaseCategoriesList)
