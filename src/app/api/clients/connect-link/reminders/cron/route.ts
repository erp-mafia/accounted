import { NextResponse } from 'next/server'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { runClientLinkReminders } from '@/lib/clients/connect-link/reminders'

export const maxDuration = 300

/**
 * GET /api/clients/connect-link/reminders/cron, hourly at :15 (vercel.json,
 * the Docker crontab). A client connect link whose steps were all done is
 * finished and its sender told; one that still waits gets a calm reminder 3
 * and 7 days after it was sent, naming what is left
 * (lib/clients/connect-link/reminders.ts).
 */
export const GET = withServiceCronContext('cron.client_link_reminders', async (_request, ctx) => {
  const result = await runClientLinkReminders(ctx.supabase, ctx.log)
  ctx.log.info('client link reminders summary', result)
  return NextResponse.json(result)
})
