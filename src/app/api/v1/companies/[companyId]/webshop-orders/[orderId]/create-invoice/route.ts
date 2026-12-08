/**
 * POST /api/v1/companies/{companyId}/webshop-orders/{orderId}/create-invoice
 * (operation webshop-orders.create-invoice).
 *
 * Contract, docs and rules live in src/lib/operations/webshop-orders.ts; the
 * dashboard route POST /api/webshop-orders/[id]/create-invoice calls the same
 * service.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { webshopOrdersCreateInvoice } from '@/lib/operations/webshop-orders'

export const POST = v1OperationHandler(webshopOrdersCreateInvoice)
