import { NextResponse } from 'next/server'
import { withCronContext } from '@/lib/api/with-cron-context'
import { withAiDeadline } from '@/lib/ai/call-limit'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { companyFeatureRollout } from '@/lib/company-features/rollout'
import { extensionRegistry } from '@/lib/extensions/registry'
import { INVOICE_INBOX_EXTENSION_ID } from '@/lib/intake/partner-delivery'
import type { ReceivedMailServices } from '@/lib/intake/received-mail'
import { isUuid } from '@/lib/invariants/uuid'
import { isMailConnectConfigured } from '@/extensions/general/mail/lib/connect-mail'
import { isGoogleMailConfigured } from '@/extensions/general/mail/lib/google-oauth'
import { runMailReader } from '@/extensions/general/mail/lib/mail-reader'
import { gmailPushEnabled, PUSH_FALLBACK, renewWatches } from '@/extensions/general/mail/lib/mail-push'

/**
 * GET /api/extensions/mail/reader/cron, every 15 minutes: received mail from
 * the connected Gmail mailboxes whose owner consented, in the companies the
 * `mail_reader` switch names (MAIL_READER_COMPANY_IDS, or an enabled
 * company_features row) or in every company (`*`), read through Accounted
 * Connect's mail family and filed into the Inkorg through the mailbox door
 * (extensions/general/mail/lib/mail-reader.ts).
 *
 * Dark until a company is switched on: with no company named the run reads
 * no table beyond the switch and calls nothing. With `*` it reads the
 * consented mailboxes of every company in one read, the one tried longest
 * ago first, as far as the run's time goes. Connect has its own switch
 * (MAIL_FAMILY_ENABLED); while it is off the first call answers
 * CONNECTOR_UPSTREAM_DISABLED and the run stops there, having read nothing.
 *
 * Writes no journal entries: what is filed becomes Inkorg underlag, like a
 * mail to the intake address.
 *
 * While mail push is on (GMAIL_PUSH_ENABLED, lib/mail-push.ts) the run first
 * makes or renews the consented mailboxes' watches, then leaves a mailbox to
 * its announcements, reading it at most hourly, only while they demonstrably
 * arrive, none waits uncovered and the last read ended well (mail-reader.ts,
 * leftToPush); its claims clear the push marks they cover. Off, the run is
 * exactly as before.
 */

// The Inkorg reads each filed document before the filing returns, so the
// run gets the same 300 s as the other routes that read documents.
export const maxDuration = 300

/** No step of the run is started that could run past this, and no model call is open after it. */
const RUN_BUDGET_MS = 270_000
/** The part of the run watches may take, before the read. */
const WATCH_BUDGET_MS = 60_000

export const GET = withCronContext(
  'cron.mail_reader',
  async (_request, ctx) => {
    const rollout = companyFeatureRollout('mail_reader')
    // `*` is every company: the reader walks the consented mailboxes, not a list of ids.
    const companyIds = rollout === 'all' ? 'all' : rollout.filter((id) => isUuid(id))
    if (companyIds !== 'all' && companyIds.length === 0) {
      ctx.log.info('mail reader skipped: no company is switched on')
      return NextResponse.json({ data: { skipped: 'no_company' } })
    }
    if (!isGoogleMailConfigured()) {
      ctx.log.info('mail reader skipped: Gmail is not configured on this installation')
      return NextResponse.json({ data: { skipped: 'google_unconfigured' } })
    }
    if (!isMailConnectConfigured()) {
      ctx.log.info('mail reader skipped: no connector key on this installation')
      return NextResponse.json({ data: { skipped: 'no_connector' } })
    }

    // The Inkorg is the invoice-inbox extension's, reached through the
    // registry like every other mail door (lib/intake/received-mail.ts).
    const services = (await extensionRegistry.get(INVOICE_INBOX_EXTENSION_ID))?.services as
      | Partial<ReceivedMailServices>
      | undefined

    const service = createServiceClientNoCookies()
    const pushOn = gmailPushEnabled()
    const watches = pushOn
      ? await renewWatches(service, { companyIds, deadlineAt: ctx.startedAt + WATCH_BUDGET_MS, log: ctx.log })
      : null

    const deadlineAt = ctx.startedAt + RUN_BUDGET_MS
    const summary = await withAiDeadline(deadlineAt, () =>
      runMailReader({
        service,
        companyIds,
        services: services ?? null,
        deadlineAt,
        log: ctx.log,
        push: pushOn,
        pushFallback: pushOn ? PUSH_FALLBACK : null,
      }),
    )
    ctx.log.info('mail reader run complete', { ...summary, ...(watches ? { watches } : {}) })
    return NextResponse.json({ data: watches ? { ...summary, watches } : summary })
  },
  { requireExtension: 'mail' },
)
