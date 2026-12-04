import { NextResponse } from 'next/server'
import type { ApiRouteDefinition, ExtensionContext } from '@/lib/extensions/types'
import type { OperationContext } from '@/lib/operations/types'
import { validateBody, validateQuery } from '@/lib/api/validate'
import { ChangeBankLedgersQuerySchema, ChangeCashAccountLedgerSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger } from '@/lib/logger'
import { sessionFailureResponse } from '@/lib/operations/session'
import { changeProviderBalanceLedger } from '@/lib/cash-accounts/ledger-change'
import { readProviderBalance } from '@/lib/cash-accounts/provider-balance-read'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'

const log = createLogger('ext:stripe:balance-account')

/** GET /balance-account: where the Stripe balance books, for the panel's row. */
export interface StripeBalanceAccountView {
  /** The balance's cash account; null until the feed's first row, or a choice, created it. */
  cash_account_id: string | null
  ledger_account: string
  /** The number's name in the company's chart, else its BAS name (1686 before the first sync seeds it); null for neither. */
  account_name: string | null
}

function operationContext(ctx: ExtensionContext): OperationContext {
  return { supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.userId, log }
}

/**
 * The account the Stripe balance books on (1686 unless the company chose its
 * own, lib/cash-accounts/provider-balance.ts), read and changed from the
 * Stripe panel. The change is the ledger change every other account has
 * (lib/cash-accounts/ledger-change.ts): unbooked rows follow the account,
 * posted verifikat stay where they are, and it can be made before the feed
 * has created the account. Owner/admin only, as that change is, on the dry
 * run too: a member is told so before the number is confirmed.
 */
export const balanceAccountRoutes: ApiRouteDefinition[] = [
  {
    method: 'GET',
    path: '/balance-account',
    handler: async (_request, ctx) => {
      try {
        const { account, ledger } = await readProviderBalance(ctx.supabase, ctx.companyId, 'stripe')
        const { data: chart, error } = await ctx.supabase
          .from('chart_of_accounts')
          .select('account_name')
          .eq('company_id', ctx.companyId)
          .eq('account_number', ledger)
          .maybeSingle()
        if (error) throw new Error(error.message)
        const view: StripeBalanceAccountView = {
          cash_account_id: account?.id ?? null,
          ledger_account: ledger,
          account_name:
            (chart as { account_name?: string | null } | null)?.account_name ?? getBASReference(ledger)?.account_name ?? null,
        }
        return NextResponse.json({ data: view })
      } catch (error) {
        ctx.log.error('stripe balance account unreadable', error as Error)
        return errorResponseFromCode('INTERNAL_ERROR', log, { requestId: ctx.requestId })
      }
    },
  },
  {
    method: 'PATCH',
    path: '/balance-account',
    requireAdmin: true,
    handler: async (request, ctx) => {
      const query = validateQuery(request, ChangeBankLedgersQuerySchema)
      if (!query.success) return query.response
      const body = await validateBody(request, ChangeCashAccountLedgerSchema)
      if (!body.success) return body.response
      const outcome = await changeProviderBalanceLedger(
        operationContext(ctx),
        'stripe',
        body.data.ledger_account,
        { dryRun: query.data.dry_run === 'true' },
      )
      if (!outcome.ok) return sessionFailureResponse(outcome, log, ctx.requestId)
      if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
      return NextResponse.json({ data: outcome.data })
    },
  },
]
