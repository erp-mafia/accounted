import { NextResponse } from 'next/server'
import { runBudget } from '@/lib/api/run-budget'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { undoTypedVoucherBankLinkRepair } from '@/lib/reconciliation/typed-voucher-link-repair'

// The way back from the one-off repair beside it: unlinks, through koppla
// bort, every row the named repair runs linked that still carries that link.
// No run is named, so a run of this route takes nothing back: to undo a run,
// name its correlation id below (the repair answers it, and its log lines
// carry it), deploy, and run this route with `vercel crons run`. The schedule
// is a placeholder; with no run named it does nothing. Removed with the
// repair route.
export const maxDuration = 300

const RUN_BUDGET_MS = 240_000

/** The repair runs to take back, by correlation id. */
const UNDO_CORRELATION_IDS: readonly string[] = []

/** GET /api/reconciliation/typed-voucher-repair/undo/cron */
export const GET = withServiceCronContext('cron.reconciliation_typed_voucher_repair_undo', async (_request, ctx) => {
  const summary = await undoTypedVoucherBankLinkRepair(ctx.supabase, {
    correlationIds: UNDO_CORRELATION_IDS,
    budget: runBudget(ctx.startedAt, RUN_BUDGET_MS),
    log: ctx.log,
  })
  ctx.log.info('typed-voucher bank link repair undo finished', summary)
  return NextResponse.json({ data: summary })
})
