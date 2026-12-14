/**
 * POST /api/v1/companies/{companyId}/spend/items/{itemId}/link-voucher (operation spend.item-link-voucher).
 *
 * Contract, docs and rules live in src/lib/operations/spend.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { spendItemLinkVoucher } from '@/lib/operations/spend'

export const POST = v1OperationHandler(spendItemLinkVoucher)
