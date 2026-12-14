import { NextResponse } from 'next/server'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { autoRunForCompany, logAutoRun, readAutoRunSettings } from '@/lib/salary/auto-run'

/** A scheduled route states its own limit (scripts/generate-crontabs.ts). */
export const maxDuration = 300

/**
 * GET /api/salary/auto-runs/cron: daily 05:00 UTC.
 * Creates the month's draft salary run for each company that turned it on
 * (company_settings.salary_auto_run_days_before), from that many days before
 * its payday, when it has none (lib/salary/auto-run.ts). Each company is its
 * own item: one that fails is logged and the rest go on.
 */
export const GET = withServiceCronContext('cron.salary_auto_runs', async (_request, ctx) => {
  const today = todayIsoStockholm()
  const settings = await readAutoRunSettings(ctx.supabase)
  let created = 0
  const summary = await ctx.forEach('company', settings, async (setting) => {
    const result = await autoRunForCompany(ctx.supabase, setting, today)
    logAutoRun(ctx.log, setting.company_id, result)
    if (result.outcome === 'created') created++
  })
  return NextResponse.json({ success: true, companies: settings.length, created, ...summary })
})
