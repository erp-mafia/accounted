import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { EXPENSE_PAYOUT_MAX_CLAIMS, prepareExpensePayoutOrder } from '@/lib/expenses/bank-payment'
import { sessionFailureResponse } from '@/lib/operations/session'

const PrepareExpensePayoutSchema = z.object({
  /** The employee's registered claims to pay, all one person's. */
  claim_ids: z.array(z.uuid()).min(1).max(EXPENSE_PAYOUT_MAX_CLAIMS),
  cash_account_id: z.uuid(),
  execution_date: z.iso.date().nullish(),
  /** The message the employee sees; "Utlägg" when left out. Cut to the giro message field (25 characters). */
  message: z.string().trim().max(140).nullish(),
  /** The dialog's own key, so a second send of the same form returns the same draft. */
  idempotency_key: z.uuid(),
})

/**
 * POST /api/payments/orders/expense-payout: prepare a draft bank payment of an
 * employee's utlägg (Betala via banken on the Utlägg page): the claims' total
 * to the account on the employee card. Nothing reaches the bank: the draft is
 * approved and signed with BankID under Betalningar like any other, and its
 * debit books the claims paid when it arrives. The rules live in
 * lib/expenses/bank-payment.ts.
 */
export const POST = withRouteContext(
  'payment_orders.prepare_expense_payout',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, PrepareExpensePayoutSchema)
    if (!validation.success) return validation.response
    const body = validation.data

    const outcome = await prepareExpensePayoutOrder(
      { supabase, companyId, userId: user.id, log },
      {
        claimIds: body.claim_ids,
        cashAccountId: body.cash_account_id,
        executionDate: body.execution_date ?? null,
        message: body.message ?? null,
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
