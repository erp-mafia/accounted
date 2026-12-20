import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { sessionFailureResponse } from '@/lib/operations/session'
import { MANUAL_PAYEE_NAME_MAX, prepareManualPaymentOrder } from '@/lib/payments/orders/prepare-manual'
import { accountNumberSchema } from '@/lib/invariants/zod'

const PrepareManualSchema = z.object({
  cash_account_id: z.uuid(),
  /** Kronor and öre. */
  amount: z.number().positive(),
  execution_date: z.iso.date().nullish(),
  payee: z.object({
    type: z.enum(['bankgiro', 'plusgiro', 'bank_account']),
    /** The bankgiro or plusgiro number. */
    number: z.string().max(20).nullish(),
    /** A bank account: the clearing number and the account number. */
    clearing: z.string().max(20).nullish(),
    account: z.string().max(30).nullish(),
    name: z.string().trim().min(1).max(MANUAL_PAYEE_NAME_MAX),
  }),
  /** The message the payee sees; cut to the giro message field (25 characters). */
  message: z.string().trim().min(1).max(140),
  /** The BAS account the payment is booked against when its debit arrives. */
  counter_account: accountNumberSchema,
  /** The dialog's own key, so a second send of the same form returns the same draft. */
  idempotency_key: z.uuid(),
})

/**
 * POST /api/payments/orders/manual: prepare a draft bank payment a person
 * enters by hand (Ny betalning under Betalningar): a payee they name, a
 * message, an amount and a day, booked against the balance-sheet account they
 * choose once its debit arrives. Nothing reaches the bank: the draft is
 * approved (a new account confirmed) and signed with BankID like a supplier
 * payment. The rules live in lib/payments/orders/prepare-manual.ts.
 */
export const POST = withRouteContext(
  'payment_orders.prepare_manual',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, PrepareManualSchema)
    if (!validation.success) return validation.response
    const body = validation.data

    const outcome = await prepareManualPaymentOrder(
      { supabase, companyId, userId: user.id, log },
      {
        cashAccountId: body.cash_account_id,
        amount: body.amount,
        executionDate: body.execution_date ?? null,
        payee: body.payee,
        message: body.message,
        counterAccount: body.counter_account,
        idempotencyKey: body.idempotency_key,
        today: todayIsoStockholm(),
      },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data }, { status: 201 })
  },
  { requireWrite: true },
)
