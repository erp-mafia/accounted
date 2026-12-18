import { NextResponse } from 'next/server'
import { updateDeadlineStatuses } from '@/lib/deadlines/status-engine'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { raiseLedgerKu31Deadlines } from '@/lib/bolaget/capital/deadlines'
import { todayIsoStockholm } from '@/lib/dates/iso'

/** The limit these runs already had as the platform default, now declared: a scheduled route states its own (scripts/generate-crontabs.ts). */
export const maxDuration = 300

/**
 * GET /api/deadlines/status/cron: daily 06:00 UTC.
 * Raises the KU31 reminder for companies whose ledger pays a dividend in the
 * inkomstår to file, and removes an open one whose year has no dividend,
 * then updates deadline statuses across all companies. A failed KU31 step
 * is logged and answered as null; the status update runs regardless.
 */
export const GET = withServiceCronContext('cron.deadlines_status', async (_request, ctx) => {
  const supabase = ctx.supabase

  let ku31: { year: number; raised: number; moved: number; removed: number; failed: number } | null = null
  try {
    ku31 = await raiseLedgerKu31Deadlines(supabase, todayIsoStockholm())
  } catch (error) {
    ctx.log.error('ku31 reminder step failed', error instanceof Error ? error : new Error(String(error)))
  }

  const result = await updateDeadlineStatuses(supabase)

  ctx.log.info('deadline status cron summary', {
    updated: result.updated,
    newlyOverdue: result.newlyOverdue,
    newlyActionNeeded: result.newlyActionNeeded,
    ku31RemindersRaised: ku31?.raised ?? null,
    ku31RemindersMoved: ku31?.moved ?? null,
    ku31RemindersRemoved: ku31?.removed ?? null,
    ku31RemindersFailed: ku31?.failed ?? null,
  })

  return NextResponse.json({
    success: true,
    updated: result.updated,
    newlyOverdue: result.newlyOverdue,
    newlyActionNeeded: result.newlyActionNeeded,
    ku31_reminders: ku31,
  })
})
