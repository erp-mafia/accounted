import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody, validateQuery } from '@/lib/api/validate'
import { ChangeBankLedgersQuerySchema, ChangeCashAccountLedgerSchema } from '@/lib/api/schemas'
import { changeCashAccountLedgers } from '@/lib/cash-accounts/ledger-change'
import { sessionFailureResponse } from '@/lib/operations/session'
import { UUID_RE } from '@/lib/invariants/uuid'

/**
 * PATCH /api/cash-accounts/[id]/ledger
 *
 * Which ledger account one bank account books on from now on, named by the
 * cash account: the door for an account no bank connection holds (a payment
 * service, a currency account, statement files). Posted verifikat stay where
 * they are; unbooked transactions follow the account. ?dry_run=true answers
 * the move with its booked and unbooked counts without writing.
 *
 * Owner/admin only. The rules live in lib/cash-accounts/ledger-change.ts,
 * shared with the v1 operation cash-accounts.change-ledgers and
 * gnubok_change_bank_ledgers.
 */
export const PATCH = withRouteContext<{ params: Promise<{ id: string }> }>(
  'cash_accounts.ledger',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const query = validateQuery(request, ChangeBankLedgersQuerySchema)
    if (!query.success) return query.response
    if (!UUID_RE.test(id)) return sessionFailureResponse({ ok: false, code: 'CASH_ACCOUNT_NOT_FOUND' }, log, requestId)
    const validation = await validateBody(request, ChangeCashAccountLedgerSchema)
    if (!validation.success) return validation.response

    const outcome = await changeCashAccountLedgers(
      { supabase, companyId, userId: user.id, log },
      { accounts: [{ cash_account_id: id, ledger_account: validation.data.ledger_account }] },
      { dryRun: query.data.dry_run === 'true' },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
