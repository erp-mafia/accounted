import { NextResponse } from 'next/server'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { sendDueSigningReminders } from '@/lib/signing/auto-reminders'

/** A scheduled route states its own limit (scripts/generate-crontabs.ts). */
export const maxDuration = 300

/**
 * GET /api/signing-requests/reminders/cron: daily 07:00 UTC (08:00 or 09:00
 * in Sweden, the start of a working day). Mails the automatic reminder to
 * every signer who has not signed and whose link runs out within three days
 * (lib/signing/auto-reminders.ts): three days before the end and again on
 * the last day, never twice within two days.
 */
export const GET = withServiceCronContext('cron.signing_reminders', async (_request, ctx) => {
  const run = await sendDueSigningReminders(ctx.supabase, ctx.log)
  ctx.log.info('signing reminder cron summary', { ...run })
  return NextResponse.json({ success: true, ...run })
})
