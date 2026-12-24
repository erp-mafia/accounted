/**
 * /api/v1/companies/{companyId}/vat/registrations: VAT registrations in
 * other countries.
 *
 * GET  : list them, with their accounts (operation vat-registrations.list).
 * POST : add one (operation vat-registrations.create).
 *
 * Contracts, docs and rules live in src/lib/operations/vat-registrations.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { vatRegistrationsCreate, vatRegistrationsList } from '@/lib/operations/vat-registrations'

export const GET = v1OperationHandler(vatRegistrationsList)
export const POST = v1OperationHandler(vatRegistrationsCreate)
