/**
 * Mail push: a new mail in a connected Gmail mailbox is read within seconds
 * of its arrival instead of at the reader's next 15-minute run.
 *
 *   1. A watch. Connect's mail family asks Gmail (users.watch, INBOX) to
 *      publish to Connect's push topic whenever the mailbox's inbox changes
 *      (connect-mail.ts, watchMailbox); the end Connect answers is kept in
 *      mail_connections.reader_watch_expires_at. Made when the person who
 *      connected the mailbox consents to scheduled reading, and by the cron
 *      for a consented mailbox without one; renewed by the cron when it ends
 *      within WATCH_RENEW_WITHIN_MS (Gmail ends a watch after seven days);
 *      stopped when the consent is taken back or the mailbox disconnected.
 *   2. An announcement. Pub/Sub's push subscription posts it to
 *      POST /api/extensions/mail/push with an OIDC token
 *      (google-push-auth.ts). It names the account and a history position,
 *      never a message.
 *   3. A read. The consented mailboxes of that address in the switched-on
 *      companies are read by the mail reader at once, after the answer
 *      (readPushedMailboxes): the same read as the cron's, the same lease.
 *
 * The cron stays the fallback: while a mailbox holds a live watch it reads
 * it at most every PUSH_FALLBACK_INTERVAL_MS, otherwise as before.
 *
 * Off unless GMAIL_PUSH_ENABLED is set: then nothing makes, renews or stops a
 * watch, the reader neither reads nor writes reader_watch_expires_at, the
 * cron reads every 15 minutes as before, and the push route answers 204 to
 * everything. On top, the mail_reader switch and the owner's consent hold
 * as for the cron.
 *
 * Gmail keeps one watch per account and Google Cloud project, whichever
 * mailbox asked for it: two companies that connected the same account share
 * it. A stop is therefore asked only when no other consented mailbox of the
 * address still holds a live watch (liveWatchElsewhere).
 */
import { createHash } from 'node:crypto'
import { after } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ConnectorCallError } from '@/lib/connect/instance/connector-fetch'
import type { ReceivedMailServices } from '@/lib/intake/received-mail'
import { createLogger, type Logger } from '@/lib/logger'
import { getAccessToken, type MailConnectionRow } from './connections'
import { MAIL_CONNECT_UNCONFIGURED, MAIL_CONNECT_UNREACHABLE, stopMailboxWatch, watchMailbox, type MailConnectDeps } from './connect-mail'
import type { PushAuthConfig } from './google-push-auth'
import { runMailReader, type MailReaderDeps, type MailReaderSummary } from './mail-reader'
import {
  clearReaderWatch,
  listReadableMailboxes,
  liveWatchElsewhere,
  readerWatchOf,
  saveReaderWatch,
} from './mail-reader-state'
import { canonicalOrigin } from './search-service'

const log = createLogger('mail-push')

/** A watch ending within this is renewed by the cron. */
export const WATCH_RENEW_WITHIN_MS = 2 * 24 * 60 * 60 * 1000
/** While push is on, the cron reads a mailbox with a live watch at most this often. */
export const PUSH_FALLBACK_INTERVAL_MS = 60 * 60 * 1000
/** Watches one cron run makes or renews; the rest wait for the next run. */
export const MAX_WATCHES_PER_RUN = 20
/** Time left that starting a watch needs: a token refresh and Connect's call. */
const WATCH_ROOM_MS = 30_000
/** A push whose mailbox another run holds waits this long between looks. */
export const PUSH_HELD_RETRY_MS = 10_000
/** ...and gives up waiting this long after it arrived; the cron's fallback reads what is left. */
export const PUSH_HELD_WAIT_MS = 150_000

/** The reader's code when no access token could be had for a watch. */
export const PUSH_TOKEN_UNAVAILABLE = 'MAIL_PUSH_TOKEN_UNAVAILABLE'

/**
 * Connect's answers that mean no watch can be made on this installation
 * now, whatever the mailbox: no push topic (or Gmail refuses it), the family
 * off, no usable key, a Connect without the operation, or Connect not
 * reachable. A cron run stops making watches at the first one.
 */
const SETUP_CODES: ReadonlySet<string> = new Set([
  'CONNECTOR_UPSTREAM_UNCONFIGURED',
  'CONNECTOR_UPSTREAM_DISABLED',
  'CONNECTOR_SCOPE_MISSING',
  'CONNECTOR_PATH_NOT_ALLOWED',
  'CONNECTOR_KEY_INVALID',
  'CONNECTOR_KEY_MISSING',
  'CONNECTOR_KEY_SUSPENDED',
  'CONNECTOR_CONTRACT_VERSION_UNSUPPORTED',
  MAIL_CONNECT_UNCONFIGURED,
  MAIL_CONNECT_UNREACHABLE,
])

type Env = Readonly<Record<string, string | undefined>>

/** GMAIL_PUSH_ENABLED: `1` or `true` turns mail push on. Unset is off. */
export function gmailPushEnabled(env: Env = process.env): boolean {
  const value = env.GMAIL_PUSH_ENABLED?.trim().toLowerCase()
  return value === '1' || value === 'true'
}

/**
 * Who may announce: the audience and the service account set on the push
 * subscription (GMAIL_PUSH_AUDIENCE, an https URL; GMAIL_PUSH_SERVICE_ACCOUNT,
 * an address). Null when either is missing or malformed: no announcement is
 * then believed.
 */
export function pushAuthConfig(env: Env = process.env): PushAuthConfig | null {
  const audience = env.GMAIL_PUSH_AUDIENCE?.trim() ?? ''
  const serviceAccount = env.GMAIL_PUSH_SERVICE_ACCOUNT?.trim() ?? ''
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(serviceAccount)) return null
  try {
    if (new URL(audience).protocol !== 'https:') return null
  } catch {
    // An audience that is no URL matches no token.
    return null
  }
  return { audience, serviceAccount }
}

/** What an announcement says: the account whose inbox changed. */
export interface PushNotification {
  emailAddress: string
  historyId: string | null
}

/**
 * The announcement in a Pub/Sub push body: `message.data` is base64 of
 * Gmail's JSON {emailAddress, historyId}. Null when the body is not one.
 */
export function parsePushNotification(body: unknown): PushNotification | null {
  const data = (body as { message?: { data?: unknown } } | null)?.message?.data
  if (typeof data !== 'string' || data.length === 0 || data.length > 4096) return null
  let decoded: unknown
  try {
    // Node's base64 reads the url-safe alphabet too.
    decoded = JSON.parse(Buffer.from(data, 'base64').toString('utf8'))
  } catch {
    // Not Gmail's JSON: not an announcement.
    return null
  }
  const { emailAddress, historyId } = (decoded ?? {}) as { emailAddress?: unknown; historyId?: unknown }
  if (typeof emailAddress !== 'string' || !/^[^\s@]{1,200}@[^\s@]{1,200}$/.test(emailAddress.trim())) return null
  const history = typeof historyId === 'string' || typeof historyId === 'number' ? String(historyId) : null
  return { emailAddress: emailAddress.trim().toLowerCase(), historyId: history && /^[0-9]{1,30}$/.test(history) ? history : null }
}

/** An address as the logs may carry it: the first 12 hex of its sha256, never the address. */
export function pushAddressTag(address: string): string {
  return createHash('sha256').update(address.trim().toLowerCase()).digest('hex').slice(0, 12)
}

export interface MailPushDeps {
  connect?: MailConnectDeps
  now?: () => number
  accessToken?: (service: SupabaseClient, connection: MailConnectionRow, options: { refresh?: boolean }) => Promise<string | null>
}

function tokenSource(deps: MailPushDeps): NonNullable<MailPushDeps['accessToken']> {
  return deps.accessToken ?? ((client, connection, options) => getAccessToken(client, connection, canonicalOrigin(), options))
}

export type WatchOutcome =
  | { outcome: 'watching'; expiresAt: string }
  /** This mailbox could not be watched now; the next cron tries again. */
  | { outcome: 'failed'; code: string }
  /** No mailbox can be watched on this installation now (SETUP_CODES). */
  | { outcome: 'unavailable'; code: string }

/**
 * Make or renew the mailbox's watch through Connect and keep its end. The
 * access token is refreshed once when Connect says the provider refused it,
 * as the reader does. Never throws for Connect's refusals.
 */
export async function startWatch(service: SupabaseClient, connection: MailConnectionRow, deps: MailPushDeps = {}): Promise<WatchOutcome> {
  const accessToken = tokenSource(deps)
  let token = await accessToken(service, connection, {})
  let refreshed = false
  for (;;) {
    if (!token) return { outcome: 'failed', code: PUSH_TOKEN_UNAVAILABLE }
    try {
      const answer = await watchMailbox(connection.company_id, token, { mailbox: connection.id, provider: 'gmail' }, deps.connect)
      await saveReaderWatch(service, connection, answer.expiration)
      return { outcome: 'watching', expiresAt: answer.expiration }
    } catch (error) {
      if (!(error instanceof ConnectorCallError)) throw error
      if (error.code === 'CONNECTOR_MAIL_RECONNECT_REQUIRED' && !refreshed) {
        refreshed = true
        token = await accessToken(service, connection, { refresh: true })
        continue
      }
      if (SETUP_CODES.has(error.code)) return { outcome: 'unavailable', code: error.code }
      return { outcome: 'failed', code: error.code }
    }
  }
}

export type StopOutcome = 'stopped' | 'shared' | 'none' | 'failed'

/**
 * Stop the mailbox's watch, before its consent goes or the mailbox is
 * disconnected (the grant is still there to ask with). Only when the reader
 * holds a live one, and only at Gmail when no other consented mailbox of the
 * account still holds one ('shared'). The kept end is cleared whatever Gmail
 * answered: a watch left behind ends by itself within seven days, and its
 * announcements read nothing for a mailbox without consent.
 */
export async function stopWatch(
  service: SupabaseClient,
  params: { companyId: string; connectionId: string },
  deps: MailPushDeps = {},
): Promise<StopOutcome> {
  const now = (deps.now ?? Date.now)()
  const held = await readerWatchOf(service, params.companyId, params.connectionId)
  if (!held?.watchExpiresAt) return 'none'
  const { connection } = held
  if (Date.parse(held.watchExpiresAt) <= now) {
    await clearReaderWatch(service, connection)
    return 'none'
  }
  if (await liveWatchElsewhere(service, connection, now)) {
    await clearReaderWatch(service, connection)
    return 'shared'
  }
  let outcome: StopOutcome = 'failed'
  try {
    const token = await tokenSource(deps)(service, connection, {})
    if (token) {
      await stopMailboxWatch(connection.company_id, token, { mailbox: connection.id, provider: 'gmail' }, deps.connect)
      outcome = 'stopped'
    }
  } catch (error) {
    if (!(error instanceof ConnectorCallError)) throw error
    log.warn('mail watch not stopped; it ends by itself within seven days', {
      companyId: connection.company_id,
      connectionId: connection.id,
      code: error.code,
    })
  }
  await clearReaderWatch(service, connection)
  return outcome
}

/**
 * After the consent to scheduled reading changed (index.ts, PUT
 * /connections/reader): start the mailbox's watch when it was given, stop it
 * when it was taken back. After the answer, so the person is not kept
 * waiting on Google; a failure only leaves the cron to try again (start) or
 * the watch to end by itself (stop). Nothing while push is off.
 */
export function afterConsentChange(
  service: SupabaseClient,
  params: { companyId: string; connectionId: string; on: boolean },
  deps: MailPushDeps = {},
): void {
  if (!gmailPushEnabled()) return
  after(async () => {
    try {
      if (!params.on) {
        const outcome = await stopWatch(service, params, deps)
        log.info('mail watch after consent taken back', { companyId: params.companyId, connectionId: params.connectionId, outcome })
        return
      }
      const held = await readerWatchOf(service, params.companyId, params.connectionId)
      if (!held?.consented || held.connection.provider !== 'gmail' || held.connection.status !== 'active') return
      const result = await startWatch(service, held.connection, deps)
      log.info('mail watch after consent given', {
        companyId: params.companyId,
        connectionId: params.connectionId,
        outcome: result.outcome,
        ...(result.outcome === 'watching' ? {} : { code: result.code }),
      })
    } catch (error) {
      log.warn('mail watch not changed after consent; the cron tries again', {
        companyId: params.companyId,
        connectionId: params.connectionId,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  })
}

export interface WatchRenewalSummary {
  /** Watches made or renewed. */
  watched: number
  /** Mailboxes whose watch could not be made this run. */
  failed: number
  /** Why no more watches were tried this run (SETUP_CODES); null when none stopped it. */
  stopped: string | null
}

/**
 * The cron's part: every consented mailbox of the switched-on companies
 * without a live watch, or whose watch ends within WATCH_RENEW_WITHIN_MS,
 * gets one, at most MAX_WATCHES_PER_RUN a run. A mailbox inside a wait
 * (paused, rate-limited) is left until the reader may read it again. The
 * first answer that says no watch can be made now ends the pass.
 */
export async function renewWatches(
  service: SupabaseClient,
  run: { companyIds: readonly string[]; deadlineAt: number; log: Logger },
  deps: MailPushDeps = {},
): Promise<WatchRenewalSummary> {
  const now = deps.now ?? Date.now
  const summary: WatchRenewalSummary = { watched: 0, failed: 0, stopped: null }
  let calls = 0
  for (const companyId of run.companyIds) {
    let mailboxes
    try {
      mailboxes = await listReadableMailboxes(service, companyId, { withWatch: true })
    } catch (error) {
      run.log.warn('mail watch renewal could not list a company\'s mailboxes', {
        companyId,
        reason: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    for (const mailbox of mailboxes) {
      if (mailbox.nextReadAt && Date.parse(mailbox.nextReadAt) > now()) continue
      if (mailbox.watchExpiresAt && Date.parse(mailbox.watchExpiresAt) - now() > WATCH_RENEW_WITHIN_MS) continue
      if (calls >= MAX_WATCHES_PER_RUN || run.deadlineAt - now() < WATCH_ROOM_MS) return summary
      calls += 1
      let result: WatchOutcome
      try {
        result = await startWatch(service, mailbox.connection, deps)
      } catch (error) {
        summary.failed += 1
        run.log.warn('mail watch failed on a mailbox', {
          companyId,
          connectionId: mailbox.connection.id,
          reason: error instanceof Error ? error.message : String(error),
        })
        continue
      }
      if (result.outcome === 'watching') {
        summary.watched += 1
        continue
      }
      if (result.outcome === 'unavailable') {
        summary.stopped = result.code
        run.log.info('mail watches not made: push is not available now', { code: result.code })
        return summary
      }
      summary.failed += 1
      run.log.warn('mail watch not made for a mailbox', { companyId, connectionId: mailbox.connection.id, code: result.code })
    }
  }
  return summary
}

export interface PushReadRun {
  service: SupabaseClient
  /** The consented mailboxes of the announced address (pushTargets). */
  targets: ReadonlyArray<{ id: string; companyId: string }>
  /** Epoch ms the announcement arrived: a read claimed at or after it has read past the change. */
  receivedAt: number
  services: Partial<ReceivedMailServices> | null
  deadlineAt: number
  log: Logger
}

export interface PushReadDeps {
  reader?: MailReaderDeps
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/**
 * Read the announced mailboxes now, through the mail reader (the same read
 * and lease as the cron's), and nothing else. A mailbox another run holds is
 * looked at again every PUSH_HELD_RETRY_MS until a run that started after
 * the announcement has read it (the reader passes over it as covered),
 * this one or another, or PUSH_HELD_WAIT_MS has passed: a mail arriving
 * while a read is under way is not left to the hourly fallback.
 */
export async function readPushedMailboxes(run: PushReadRun, deps: PushReadDeps = {}): Promise<MailReaderSummary[]> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const mailboxIds = new Set(run.targets.map((target) => target.id))
  const companyIds = [...new Set(run.targets.map((target) => target.companyId))]
  const passes: MailReaderSummary[] = []
  const waitUntil = Math.min(run.receivedAt + PUSH_HELD_WAIT_MS, run.deadlineAt)
  for (;;) {
    const summary = await runMailReader(
      { service: run.service, companyIds, services: run.services, deadlineAt: run.deadlineAt, log: run.log, mailboxIds, changedAt: run.receivedAt },
      deps.reader,
    )
    passes.push(summary)
    if (summary.held === 0 || summary.skipped || summary.stopped) return passes
    if (now() + PUSH_HELD_RETRY_MS > waitUntil) return passes
    await sleep(PUSH_HELD_RETRY_MS)
  }
}
