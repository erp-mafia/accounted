import { NextResponse } from 'next/server'
import type { ApiRouteDefinition } from '@/lib/extensions/types'
import { requireWritePermission } from '@/lib/auth/require-write'
import { attachMigratedCustomerPayments } from '@/lib/invoices/attach-migrated-customer-payments'
import { isProviderImportRunning } from './deduction-backfill'

const PATH = '/customer-payment-links'

function failure() {
  return NextResponse.json(
    {
      error: {
        code: 'CUSTOMER_PAYMENT_LINKS_FAILED',
        message: 'Fakturorna kunde inte kopplas. Försök igen: det som redan är kopplat ligger kvar.',
        message_en: 'The invoices could not be linked. Try again: what is already linked stays linked.',
      },
    },
    { status: 500 },
  )
}

/**
 * Paid customer invoices an earlier import left without a link to the
 * verifikat that booked their payment (attach-migrated-customer-payments.ts).
 * New imports make the link themselves; this is the door for the invoices that
 * came in before, and for any an import did not reach. GET says how many can
 * be linked now and writes nothing; POST links them. The extension dispatcher
 * enforces sign-in, MFA and company membership.
 */
export const customerPaymentLinkRoutes: ApiRouteDefinition[] = [
  {
    method: 'GET',
    path: PATH,
    // The count reads the whole company's imported books, and only someone who
    // may link is offered it: a viewer is refused before it runs.
    requireWrite: true,
    handler: async (_request, ctx) => {
      try {
        // An import in progress links its own; asking now would count those.
        const importRunning = await isProviderImportRunning(ctx.supabase, ctx.companyId)
        const linkable = importRunning
          ? 0
          : (await attachMigratedCustomerPayments({
              supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.userId, dryRun: true,
            })).attached
        return NextResponse.json({ data: { linkable } }, { headers: { 'Cache-Control': 'no-store' } })
      } catch (error) {
        ctx.log.error('customer payment link status failed', error as Error)
        return failure()
      }
    },
  },
  {
    method: 'POST',
    path: PATH,
    requireWrite: true,
    handler: async (_request, ctx) => {
      const write = await requireWritePermission(ctx.supabase, ctx.userId, { companyId: ctx.companyId })
      if (!write.ok) return write.response
      try {
        if (await isProviderImportRunning(ctx.supabase, ctx.companyId)) {
          return NextResponse.json(
            {
              error: {
                code: 'CUSTOMER_PAYMENT_LINKS_IMPORT_RUNNING',
                message: 'En import pågår. Vänta tills den är klar och försök igen.',
                message_en: 'An import is running. Wait until it has finished and try again.',
              },
            },
            { status: 409 },
          )
        }
        const { attached, failed, documents } = await attachMigratedCustomerPayments({
          supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.userId,
        })
        return NextResponse.json({ data: { linked: attached, failed, documents } })
      } catch (error) {
        ctx.log.error('customer payment links failed', error as Error)
        return failure()
      }
    },
  },
]
