/**
 * GET /api/v1/companies/{companyId}/reports/vat-registration (operation reports.vat-registration).
 *
 * Contract, docs and rules live in src/lib/operations/vat-registrations.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { vatRegistrationsReport } from '@/lib/operations/vat-registrations'

export const GET = v1OperationHandler(vatRegistrationsReport)
