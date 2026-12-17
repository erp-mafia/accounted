import { after, NextResponse } from 'next/server'
import { withAiDeadline } from '@/lib/ai/call-limit'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { companyFeatureRollout } from '@/lib/company-features/rollout'
import { extensionRegistry } from '@/lib/extensions/registry'
import { INVOICE_INBOX_EXTENSION_ID } from '@/lib/intake/partner-delivery'
import type { ReceivedMailServices } from '@/lib/intake/received-mail'
import { isUuid } from '@/lib/invariants/uuid'
import { createLogger } from '@/lib/logger'
import { isMailConnectConfigured } from '@/extensions/general/mail/lib/connect-mail'
import { isGoogleMailConfigured } from '@/extensions/general/mail/lib/google-oauth'
import { verifyPushToken } from '@/extensions/general/mail/lib/google-push-auth'
import {
  gmailPushEnabled,
  parsePushNotification,
  pushAddressTag,
  pushAuthConfig,
  readPushedMailboxes,
} from '@/extensions/general/mail/lib/mail-push'
import { markPushed, pushTargets } from '@/extensions/general/mail/lib/mail-reader-state'

const log = createLogger('mail.push')

/**
 * POST /api/extensions/mail/push: Gmail's announcement that a connected
 * mailbox's inbox changed, delivered by the Google Pub/Sub push subscription
 * on Connect's push topic (extensions/general/mail/lib/mail-push.ts).
 *
 * No session: Pub/Sub calls it. Authenticity is the subscription's OIDC
 * token, a Google-signed JWT in Authorization, verified against Google's
 * public keys for its audience (GMAIL_PUSH_AUDIENCE) and service account
 * (GMAIL_PUSH_SERVICE_ACCOUNT) (lib/google-push-auth.ts).
 *
 * The body is Pub/Sub's push wrapper ({message: {data, ...}, subscription}:
 * the subscription must not unwrap the payload), and `message.data` is
 * Gmail's base64 JSON {emailAddress, historyId}. The announcement names an
 * address and a history position, never a message, and comes for label
 * changes too. The consented Gmail mailboxes of that address in the
 * companies the mail_reader switch names (every company with `*`) are
 * recorded as announced and marked (mail-reader-state.ts, markPushed); only
 * the announcement that set a mark starts a read, after the answer
 * (next/server after(), readPushedMailboxes), with the cron's lease. The
 * others are coalesced into it. Pub/Sub wants a quick 2xx and delivers again
 * otherwise:
 *
 *   204  read started, coalesced, or nothing to read (push off, the mail
 *        extension off, no company switched on, no consented mailbox of
 *        the address, a body that is no announcement)
 *   401  no valid token
 *   503  push is on without the subscription's identity, or the mailboxes
 *        could not be looked up or marked: Pub/Sub delivers again later
 *
 * The address is never logged, only a keyed hash of it (pushAddressTag).
 */

// The read files mail into the Inkorg, which reads each document before the
// filing returns: the cron's 300 s.
export const maxDuration = 300

/** No step of the read is started that could run past this, and no model call is open after it. */
const RUN_BUDGET_MS = 270_000

const nothing = () => new NextResponse(null, { status: 204 })

export async function POST(request: Request) {
  const receivedAt = Date.now()
  if (!gmailPushEnabled()) return nothing()
  const auth = pushAuthConfig()
  if (!auth) {
    log.error('mail push is on without the subscription identity (GMAIL_PUSH_AUDIENCE, GMAIL_PUSH_SERVICE_ACCOUNT)')
    return NextResponse.json({ error: 'push_not_configured' }, { status: 503 })
  }
  if (!(await extensionRegistry.get('mail'))) return nothing()

  const verdict = await verifyPushToken(request.headers.get('authorization'), auth)
  if (!verdict.ok) {
    log.warn('mail push token refused', { reason: verdict.reason })
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  const notification = parsePushNotification(await request.json().catch(() => null))
  if (!notification) {
    // A message that is no announcement never becomes one: acknowledged, not delivered again.
    log.warn('mail push message is no announcement')
    return nothing()
  }
  const addressTag = pushAddressTag(notification.emailAddress)

  // `*` is every company, as for the cron: the address alone finds its mailboxes.
  const rollout = companyFeatureRollout('mail_reader')
  const companyIds = rollout === 'all' ? 'all' : rollout.filter((id) => isUuid(id))
  if ((companyIds !== 'all' && companyIds.length === 0) || !isGoogleMailConfigured() || !isMailConnectConfigured()) {
    log.info('mail push read nothing: the reader is off here', { addressTag })
    return nothing()
  }

  const service = createServiceClientNoCookies()
  let owned: Array<{ id: string; companyId: string }>
  let named: number
  try {
    const targets = await pushTargets(service, notification.emailAddress, companyIds)
    named = targets.length
    if (targets.length === 0) {
      log.info('mail push for no consented mailbox', { addressTag })
      return nothing()
    }
    const marked = await markPushed(service, targets, receivedAt)
    owned = targets.filter((target) => marked.has(target.id))
  } catch (error) {
    log.error('mail push could not look up or mark the mailboxes', error instanceof Error ? error : new Error(String(error)), { addressTag })
    return NextResponse.json({ error: 'lookup_failed' }, { status: 503 })
  }
  if (owned.length === 0) {
    // An earlier announcement's read covers this one.
    log.info('mail push coalesced', { addressTag, mailboxes: named })
    return nothing()
  }

  after(async () => {
    try {
      // The Inkorg is the invoice-inbox extension's, reached through the registry as the cron does.
      const services = (await extensionRegistry.get(INVOICE_INBOX_EXTENSION_ID))?.services as Partial<ReceivedMailServices> | undefined
      const deadlineAt = receivedAt + RUN_BUDGET_MS
      const passes = await withAiDeadline(deadlineAt, () =>
        readPushedMailboxes({ service, targets: owned, services: services ?? null, deadlineAt, log }),
      )
      log.info('mail push read complete', {
        addressTag,
        historyId: notification.historyId,
        mailboxes: owned.length,
        passes: passes.length,
        filed: passes.reduce((sum, pass) => sum + pass.filed, 0),
        stopped: passes[passes.length - 1]?.stopped ?? null,
      })
    } catch (error) {
      log.error('mail push read failed; the cron reads the mailbox', error instanceof Error ? error : new Error(String(error)), { addressTag })
    }
  })
  return nothing()
}
