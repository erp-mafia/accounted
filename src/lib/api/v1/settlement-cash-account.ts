import type { NextResponse } from 'next/server'
import type { ApiV1Context } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode } from '@/lib/api/v1/errors'
import { DEFAULT_SETTLEMENT_ACCOUNT } from '@/lib/reconciliation/cash-account-scope'

export interface SettlementCashAccount {
  id: string
  currency: string | null
  is_primary: boolean | null
}

/**
 * The cash account a v1 bank reconciliation (run and status) is scoped to,
 * read by its settlement account (BAS code), so the matcher and the status
 * look at this exact account, not every account in its currency. The default
 * '1930' is exempt from the existence check: without a row it falls back to
 * currency-only scoping. A non-default unknown account is refused.
 *
 * A failed read is answered as the error it is, never as "no such account":
 * for 1930 that would widen the scope to every account in the currency.
 */
export async function readSettlementCashAccount(
  ctx: ApiV1Context,
  accountNumber: string,
): Promise<{ ok: true; cashAccount: SettlementCashAccount | null } | { ok: false; response: NextResponse }> {
  const { data, error } = await ctx.supabase
    .from('cash_accounts')
    .select('id, currency, is_primary')
    .eq('company_id', ctx.companyId!)
    .eq('ledger_account', accountNumber)
    .maybeSingle()
  if (error) {
    return { ok: false, response: await v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId }) }
  }
  if (!data && accountNumber !== DEFAULT_SETTLEMENT_ACCOUNT) {
    return {
      ok: false,
      response: await v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: {
          issues: [{ field: 'account_number', message: 'Okänt kassakonto för det här företaget' }],
        },
      }),
    }
  }
  return { ok: true, cashAccount: (data as SettlementCashAccount | null) ?? null }
}
