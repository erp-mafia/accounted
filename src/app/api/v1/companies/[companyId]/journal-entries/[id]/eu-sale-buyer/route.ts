/**
 * PUT /api/v1/companies/{companyId}/journal-entries/{id}/eu-sale-buyer: name
 * or remove the buyer of an EU sale booked without a customer invoice
 * (operation journal-entries.set-eu-sale-buyer).
 *
 * Contract, docs and rules live in src/lib/operations/journal-entries.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { journalEntriesSetEuSaleBuyer } from '@/lib/operations/journal-entries'

export const PUT = v1OperationHandler(journalEntriesSetEuSaleBuyer)
