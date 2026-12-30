/**
 * GET /api/v1/companies/{companyId}/invoice-designs: the looks the company's
 * invoices and quotes can print in (operation invoice-designs.list).
 *
 * Contract, docs and rules live in src/lib/operations/invoice-designs.ts.
 */
import { invoiceDesignsList } from '@/lib/operations/invoice-designs'
import { v1OperationHandler } from '@/lib/operations/v1'

export const GET = v1OperationHandler(invoiceDesignsList)
