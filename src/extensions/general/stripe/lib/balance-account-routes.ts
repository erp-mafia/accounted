import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { ApiRouteDefinition, ExtensionContext } from '@/lib/extensions/types'
import type { OperationContext } from '@/lib/operations/types'
import { validateBody, validateQuery } from '@/lib/api/validate'
import { ChangeCashAccountLedgerSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger } from '@/lib/logger'
import { sessionFailureResponse } from '@/lib/operations/session'
import { changeProviderBalanceLedger } from '@/lib/cash-accounts/ledger-change'
import { readOrPlanProviderBalance, readProviderBalance } from '@/lib/cash-accounts/provider-balance-read'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'

const log = createLogger('ext:stripe:balance-account')

/** GET /balance-account: where a Stripe account's balance books, for the panel's row. */
export interface StripeBalanceAccountView {
  /** The balance's cash account; null until the feed's first row, or a choice, created it. */
  cash_account_id: string | null
  /** The number it books on, or would be made on; null when no free number is left for it. */
  ledger_account: string | null
  /** The number's name in the company's chart, else its BAS name (1686 before the first sync seeds it), else the name it is made with; null for none. */
  account_name: string | null
}

/** Which connection's balance: `connection_id` (one of the company's active ones), else its first. */
const BalanceAccountQuerySchema = z.object({
  connection_id: z.string().uuid().optional(),
  dry_run: z.enum(['true', 'false']).optional(),
}).strict()

const NOT_CONNECTED_MESSAGE = 'Inget anslutet Stripe-konto.'

function operationContext(ctx: ExtensionContext): OperationContext {
  return { supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.userId, log }
}

/**
 * The Stripe account whose balance is read or changed: the active connection
 * `connectionId` names, else the company's first active one (by when it was
 * connected). Null with no active connection: the balance that names no
 * Stripe account. 'not_found' for a connection_id that is not an active one
 * of the company.
 */
async function balanceOwnerOf(
  ctx: ExtensionContext,
  connectionId: string | undefined,
): Promise<{ account: string; label: string | null } | null | 'not_found'> {
  let query = ctx.supabase
    .from('stripe_connections')
    .select('id, stripe_account_id, display_name')
    .eq('company_id', ctx.companyId)
    .eq('status', 'active')
  if (connectionId) query = query.eq('id', connectionId)
  const { data, error } = await query.order('connected_at', { ascending: true }).limit(1)
  if (error) throw new Error(`stripe connections unreadable: ${error.message}`)
  const row = (data ?? [])[0] as { stripe_account_id: string | null; display_name: string | null } | undefined
  if (!row?.stripe_account_id) return connectionId ? 'not_found' : null
  return { account: row.stripe_account_id, label: row.display_name ?? null }
}

/**
 * The account a Stripe account's balance books on (1686 for the company's
 * first Stripe account unless the company chose its own, a free-use bank
 * account for each further one, lib/cash-accounts/provider-balance.ts), read
 * and changed from that account's card on the Stripe panel. The change is
 * the ledger change every other account has (lib/cash-accounts/ledger-change.ts):
 * unbooked rows follow the account, posted verifikat stay where they are, and
 * it can be made before the feed has created the account. Owner/admin only,
 * as that change is, on the dry run too: a member is told so before the
 * number is confirmed.
 */
export const balanceAccountRoutes: ApiRouteDefinition[] = [
  {
    method: 'GET',
    path: '/balance-account',
    handler: async (request, ctx) => {
      const query = validateQuery(request, BalanceAccountQuerySchema)
      if (!query.success) return query.response
      try {
        const owner = await balanceOwnerOf(ctx, query.data.connection_id)
        if (owner === 'not_found') return NextResponse.json({ error: NOT_CONNECTED_MESSAGE }, { status: 404 })
        const { account, ledger, name } = owner
          ? await readOrPlanProviderBalance(ctx.supabase, ctx.companyId, { provider: 'stripe', ...owner })
          : { ...(await readProviderBalance(ctx.supabase, ctx.companyId, 'stripe')), name: null }
        let chartName: string | null = null
        if (ledger) {
          const { data: chart, error } = await ctx.supabase
            .from('chart_of_accounts')
            .select('account_name')
            .eq('company_id', ctx.companyId)
            .eq('account_number', ledger)
            .maybeSingle()
          if (error) throw new Error(error.message)
          chartName = (chart as { account_name?: string | null } | null)?.account_name ?? null
        }
        const view: StripeBalanceAccountView = {
          cash_account_id: account?.id ?? null,
          ledger_account: ledger,
          account_name: chartName ?? (ledger ? getBASReference(ledger)?.account_name : null) ?? name ?? null,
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
      const query = validateQuery(request, BalanceAccountQuerySchema)
      if (!query.success) return query.response
      const body = await validateBody(request, ChangeCashAccountLedgerSchema)
      if (!body.success) return body.response
      let owner: Awaited<ReturnType<typeof balanceOwnerOf>>
      try {
        owner = await balanceOwnerOf(ctx, query.data.connection_id)
      } catch (error) {
        ctx.log.error('stripe connection unreadable', error as Error)
        return errorResponseFromCode('INTERNAL_ERROR', log, { requestId: ctx.requestId })
      }
      if (owner === 'not_found') return NextResponse.json({ error: NOT_CONNECTED_MESSAGE }, { status: 404 })
      const outcome = await changeProviderBalanceLedger(
        operationContext(ctx),
        'stripe',
        body.data.ledger_account,
        { dryRun: query.data.dry_run === 'true', ...(owner ? { owner } : {}) },
      )
      if (!outcome.ok) return sessionFailureResponse(outcome, log, ctx.requestId)
      if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
      return NextResponse.json({ data: outcome.data })
    },
  },
]
