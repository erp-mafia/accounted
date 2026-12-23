import { NextResponse } from 'next/server'
import { updateDeadlineStatuses } from '@/lib/deadlines/status-engine'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { raiseLedgerKu31Deadlines } from '@/lib/bolaget/capital/deadlines'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { toError } from '@/lib/errors/to-error'

/** The limit these runs already had as the platform default, now declared: a scheduled route states its own (scripts/generate-crontabs.ts). */
export const maxDuration = 300

/**
 * GET /api/deadlines/status/cron: daily 06:00 UTC.
 * Updates deadline statuses across all companies, then raises the KU31
 * reminder for companies whose ledger pays or decides a dividend in the
 * inkomstår to file. The statuses go first: the reminders read the ledger and
 * take longer. Each step runs whatever became of the other, and then the run
 * fails if either did, or if the reminders had to leave something out: the
 * watch over the scheduled jobs (lib/cron/watch.ts) mails the reasons of a
 * failed run, while a line in the log reaches nobody.
 */
export const GET = withServiceCronContext('cron.deadlines_status', async (_request, ctx) => {
  const failures: string[] = []
  const attempt = async <T>(what: string, step: Promise<T>): Promise<T | null> => {
    try {
      return await step
    } catch (error) {
      failures.push(`${what}: ${toError(error).message}`)
      return null
    }
  }

  const statuses = await attempt('statuses', updateDeadlineStatuses(ctx.supabase))
  const ku31 = await attempt('KU31 reminders', raiseLedgerKu31Deadlines(ctx.supabase, todayIsoStockholm()))
  if (ku31 && ku31.failed > 0) {
    // The run's row keeps the start of the text: how many and why, then for whom.
    const whom = ku31.companies.length > 0 ? `, companies ${ku31.companies.join(', ')}` : ''
    failures.push(`KU31 reminders: ${ku31.failed} failed, ${ku31.raised} raised, ${ku31.reopened} reopened, ${ku31.moved} moved (${ku31.reasons.join('; ')})${whom}`)
  }

  ctx.log.info('deadline status cron summary', {
    updated: statuses?.updated ?? null,
    newlyOverdue: statuses?.newlyOverdue ?? null,
    newlyActionNeeded: statuses?.newlyActionNeeded ?? null,
    ku31RemindersRaised: ku31?.raised ?? null,
    ku31RemindersReopened: ku31?.reopened ?? null,
    ku31RemindersMoved: ku31?.moved ?? null,
    ku31RemindersFailed: ku31?.failed ?? null,
  })
  if (failures.length > 0) throw new Error(failures.join('; '))

  return NextResponse.json({ success: true, ...statuses, ku31_reminders: ku31 })
})
