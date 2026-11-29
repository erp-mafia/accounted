import { NextResponse } from 'next/server'
import { runBudget } from '@/lib/api/run-budget'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { repairTypedVoucherBankLinks } from '@/lib/reconciliation/typed-voucher-link-repair'

// One-off (crm#1958 follow-up): links the bank rows the typed-voucher doors
// left open beside the verifikat that books them
// (lib/reconciliation/typed-voucher-link-repair.ts). Run by hand with
// `vercel crons run`. Its monthly schedule is there because a run by hand
// needs one; a scheduled run while the route is still here is the same as
// running it again (it links only what is left). Remove this route, the undo
// route beside it and their vercel.json entries once the run is checked.
export const maxDuration = 300

/** No company or verifikat is started after this: one verifikat is a handful of reads. */
const RUN_BUDGET_MS = 240_000

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * GET /api/reconciliation/typed-voucher-repair/cron
 *
 * One correlation id for the run: the uuid of the run's request id, so the
 * events it writes and its log lines name the same id. A run that stopped at
 * its budget answers complete: false; running it again finishes the rest.
 */
export const GET = withServiceCronContext('cron.reconciliation_typed_voucher_repair', async (_request, ctx) => {
  const fromRequest = ctx.requestId.replace(/^cron_/, '')
  const correlationId = UUID.test(fromRequest) ? fromRequest : crypto.randomUUID()
  const summary = await repairTypedVoucherBankLinks(ctx.supabase, {
    correlationId,
    budget: runBudget(ctx.startedAt, RUN_BUDGET_MS),
    log: ctx.log,
  })
  ctx.log.info('typed-voucher bank link repair finished', summary)
  if (!summary.complete) {
    ctx.log.warn('typed-voucher bank link repair stopped at its budget; run it again for the rest', { correlationId })
  }
  return NextResponse.json({ data: summary })
})
