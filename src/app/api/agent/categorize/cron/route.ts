import { NextResponse } from 'next/server'
import { withCronContext } from '@/lib/api/with-cron-context'
import { createServiceClient } from '@/lib/supabase/server'
import { getAiStatus } from '@/lib/ai'
import { planAssistantReads } from '@/lib/agent/categorize/plan-reads'
import { readTransaction, storeRead } from '@/lib/agent/categorize/read'
import { loadAssistantReadBudget, reserveAssistantRead } from '@/lib/agent/categorize/read-budget'

const PER_RUN = Number(process.env.ASSISTANT_READS_PER_RUN ?? 25)
const PER_COMPANY = Number(process.env.ASSISTANT_READS_PER_COMPANY ?? 8)
const WINDOW_DAYS = Number(process.env.ASSISTANT_READS_WINDOW_DAYS ?? 45)
/** Background reads take two samples: the row's opener can always ask for a fuller one. */
const SAMPLES = Number(process.env.ASSISTANT_READS_SAMPLES ?? 2)

/** The limit these runs already had as the platform default, now declared: a scheduled route states its own (scripts/generate-crontabs.ts). */
export const maxDuration = 300

/**
 * GET /api/agent/categorize/cron, every ten minutes.
 *
 * Reads the unbooked transactions where a read helps the most (the rows
 * planAssistantReads picks), so the transactions list and the review open
 * with the assistant's pick already there. Writes nothing to the journal: a
 * read is a stored proposal, the booking is still the person's click (or,
 * for a sure read with a receipt behind it, the row's Bokför).
 *
 * Each read is reserved against the day's ceiling (lib/agent/categorize/
 * read-budget.ts) right before the model is asked, never after and never for
 * the whole plan at once: a run that overlaps another plans from the same
 * count, and only the reservation tells them apart.
 *
 * `ASSISTANT_READS_MODE=off` is the kill switch; an installation without
 * an AI backend skips quietly.
 */
export const GET = withCronContext('cron.assistant_reads', async (_request, ctx) => {
  if (process.env.ASSISTANT_READS_MODE === 'off') {
    return NextResponse.json({ success: true, skipped: true, reason: 'ASSISTANT_READS_MODE=off', planned: 0 })
  }
  if (!getAiStatus().configured) {
    return NextResponse.json({ success: true, skipped: true, reason: 'ai_unconfigured', planned: 0 })
  }

  const supabase = createServiceClient()
  const plan = await planAssistantReads(supabase, {
    perRun: PER_RUN,
    perCompany: PER_COMPANY,
    windowDays: WINDOW_DAYS,
    budget: await loadAssistantReadBudget(supabase),
  })
  ctx.log.info('assistant reads planned', { planned: plan.length })

  let refused = 0
  const summary = await ctx.forEach('transaction', plan, async (item, itemCtx) => {
    if (!(await reserveAssistantRead(supabase, item.companyId, item.kind))) {
      refused++
      return
    }
    const { read } = await readTransaction(supabase, item.companyId, item.tx, {
      entityType: item.entityType,
      vatRegistered: item.vatRegistered,
      samples: SAMPLES,
    })
    await storeRead(supabase, item.companyId, read)
    itemCtx.log.info('assistant read stored', {
      companyId: item.companyId,
      transactionId: item.tx.id,
      account: read.account,
      confidence: read.confidence,
      hasUnderlag: read.has_underlag,
    })
  })

  return NextResponse.json({
    success: true,
    planned: plan.length,
    succeeded: summary.succeeded - refused,
    refused,
    failed: summary.failed,
  })
})
