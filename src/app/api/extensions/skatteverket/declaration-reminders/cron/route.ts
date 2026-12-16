import { NextResponse } from 'next/server'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { isSkatteverketEnabled } from '@/lib/skatteverket/enabled'
import { sendSkvDeclarationReminders } from '@/extensions/general/skatteverket/lib/declaration-reminder'

export const maxDuration = 300

/**
 * Companies are started for this long, leaving room for the last company's
 * mails inside the 300 s; the next run takes the rest.
 */
const TIME_BUDGET_MS = 240_000

/**
 * GET /api/extensions/skatteverket/declaration-reminders/cron: at 06:15,
 * 07:15, 08:15 and 09:15 UTC (vercel.json, the Docker crontab). Most moms and
 * AGI deadlines share a day, so one run may not reach everyone; the later
 * runs take the rest, and the claims keep anyone from a second mail.
 *
 * A few days before a momsdeklaration or an AGI is due, mails each person
 * whose own Skatteverket connection to the company needs a new BankID login,
 * once per deadline (lib/declaration-reminder.ts says who exactly). Quiet
 * without the extension (the wrapper's skip) and with the integration off.
 */
export const GET = withServiceCronContext(
  'cron.skatteverket_declaration_reminders',
  async (_request, ctx) => {
    if (!isSkatteverketEnabled()) {
      return NextResponse.json({ skipped: true, reason: 'skatteverket_off', mailed: 0 })
    }
    const result = await sendSkvDeclarationReminders(ctx.supabase, ctx.log, { budgetMs: TIME_BUDGET_MS })
    ctx.log.info('skatteverket declaration reminders summary', { ...result })
    return NextResponse.json(result)
  },
  { requireExtension: 'skatteverket' },
)
