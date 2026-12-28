/**
 * POST /api/v1/companies/{companyId}/salary-runs/{id}/payment-orders: the
 * run's net pay as draft bank payments, one per employee
 * (operation salary-runs.prepare-bank-payment).
 *
 * Contract, docs and rules live in src/lib/operations/salary-run-bank-payment.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { salaryRunsPrepareBankPayment } from '@/lib/operations/salary-run-bank-payment'

export const POST = v1OperationHandler(salaryRunsPrepareBankPayment)
