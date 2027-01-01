import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { RemoveCashAccountQuerySchema } from '@/lib/api/schemas'
import { disconnectFetchAccount } from '@/lib/cash-accounts/manage'
import { sessionFailureResponse } from '@/lib/operations/session'
import { UUID_RE } from '@/lib/invariants/uuid'

/**
 * POST /api/cash-accounts/[id]/disconnect
 *
 * "Ta bort" on an Avanza/Northmill account with bank rows: only its tie to the BankID fetch
 * goes; the account and its rows stay as a plain bank account (disconnectFetchAccount).
 * ?dry_run=true says whether the account is a fetch account and how many rows it holds, so
 * the dialog can choose between disconnecting and removing. Owner/admin, like removal.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'cash_accounts.disconnect_fetch',
  async (request, { supabase, companyId, log, requestId, user }, { params }) => {
    const { id } = await params
    const query = validateQuery(request, RemoveCashAccountQuerySchema)
    if (!query.success) return query.response
    if (!UUID_RE.test(id)) return sessionFailureResponse({ ok: false, code: 'CASH_ACCOUNT_NOT_FOUND' }, log, requestId)
    const outcome = await disconnectFetchAccount({ supabase, companyId, userId: user.id, log }, id, {
      dryRun: query.data.dry_run === 'true',
    })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
