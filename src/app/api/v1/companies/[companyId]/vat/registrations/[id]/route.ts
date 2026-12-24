/**
 * /api/v1/companies/{companyId}/vat/registrations/{id}: one VAT registration
 * in another country.
 *
 * PATCH : change or archive it (operation vat-registrations.update).
 *
 * Contracts, docs and rules live in src/lib/operations/vat-registrations.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { vatRegistrationsUpdate } from '@/lib/operations/vat-registrations'

export const PATCH = v1OperationHandler(vatRegistrationsUpdate)
