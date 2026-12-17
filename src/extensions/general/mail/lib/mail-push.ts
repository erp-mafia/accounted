/**
 * Mail push: a new mail in a connected Gmail mailbox is read within seconds
 * of its arrival instead of at the reader's next 15-minute run.
 *
 *   1. A watch. Connect's mail family asks Gmail (users.watch, INBOX) to
 *      publish to Connect's push topic whenever the mailbox's inbox changes
 *      (connect-mail.ts, watchMailbox); the end Connect answers is kept in
 *      mail_connections.reader_watch_expires_at. Made when the person who
 *      connected the mailbox consents to automatic reading (by connecting a
 *      new mailbox, or with the switch on Vägar in), and by the cron
 *      for a consented mailbox without one; renewed by the cron when it ends
 *      within WATCH_RENEW_WITHIN_MS (Gmail ends a watch after seven days);
 *      stopped when the consent is taken back or the mailbox disconnected.
 *      The consent's last word decides (reconcileWatch).
 *   2. An announcement. Pub/Sub's push subscription posts it to
 *      POST /api/extensions/mail/push with an OIDC token
 *      (google-push-auth.ts). It names the account and a history position,
 *      never a message, and comes for label changes too, up to one a second
 *      per account. Each verified one records reader_last_push_at on the
 *      mailboxes it names, and marks each no read has yet to cover
 *      (reader_push_pending_at, mail-reader-state.ts markPushed).
 *   3. A read, coalesced. Only the announcement that set a mark starts a
 *      read, after the answer (readPushedMailboxes), and no sooner than
 *      PUSH_MIN_INTERVAL_MS after the mailbox's last read started: a burst of
 *      announcements is one read. The read's claim clears every mark made
 *      before it; a mark made during the read is the next announcement's,
 *      and one left behind is taken over after PUSH_MARK_STALE_MS or read by
 *      the cron.
 *
 * The cron stays the fallback. It reads a watched mailbox at most every
 * PUSH_FALLBACK_INTERVAL_MS only while announcements demonstrably arrive (one
 * within PUSH_SEEN_WITHIN_MS) and none waits uncovered; otherwise every run,
 * as before (mail-reader.ts, leftToPush).
 *
 * Off unless GMAIL_PUSH_ENABLED is set (push-switch.ts): then nothing makes,
 * renews or stops a watch, nothing reads or writes the push columns, the
 * cron reads every 15 minutes as before, and the push route answers 204 to
 * everything. On top, the mail_reader switch and the owner's consent hold
 * as for the cron.
 *
 * Gmail keeps one watch per account and Google Cloud project, whichever
 * mailbox asked for it: two companies that connected the same account share
 * it. A stop is therefore asked only when no other consented mailbox of the
 * address still holds a live watch (liveWatchElsewhere).
 */
import { createHmac, hkdfSync, randomBytes } from 'node:crypto'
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
  listAllReadableMailboxes,
  listReadableMailboxes,
  liveWatchElsewhere,
  pushStates,
  readerWatchOf,
  saveReaderWatch,
  type PushState,
  type ReadableMailbox,
  type ReaderCompanies,
} from './mail-reader-state'
import { gmailPushEnabled } from './push-switch'
import { canonicalOrigin } from './search-service'

export { gmailPushEnabled } from './push-switch'

const log = createLogger('mail-push')

/** A watch ending within this is renewed by the cron. */
export const WATCH_RENEW_WITHIN_MS = 2 * 24 * 60 * 60 * 1000
/** While announcements arrive, the cron reads a watched mailbox at most this often. */
export const PUSH_FALLBACK_INTERVAL_MS = 60 * 60 * 1000
/** Announcements count as arriving while the last one is younger than this; else the cron reads every run. */
export const PUSH_SEEN_WITHIN_MS = 6 * 60 * 60 * 1000
/** The cron's fallback, as the reader takes it (mail-reader.ts, pushFallback). */
export const PUSH_FALLBACK = { intervalMs: PUSH_FALLBACK_INTERVAL_MS, pushSeenWithinMs: PUSH_SEEN_WITHIN_MS } as const
/** Watches one cron run makes or renews; the rest wait for the next run. */
export const MAX_WATCHES_PER_RUN = 20
/** Time left that starting a watch needs: a token refresh and Connect's call. */
const WATCH_ROOM_MS = 30_000
/**
 * A pushed read starts no sooner than this after the mailbox's last read
 * started. A read is up to two of Connect's per-mailbox calls (`messages`,
 * `fetch`), and Connect allows three a minute.
 */
export const PUSH_MIN_INTERVAL_MS = 30_000
/** A pushed read whose mailbox another run holds looks again this often. */
export const PUSH_HELD_POLL_MS = 10_000
/** Time left that starting a read needs; past it a mark stays for the next announcement or the cron. */
const PUSH_READ_ROOM_MS = 120_000

/** The reader's code when no access token could be had for a watch. */
export const PUSH_TOKEN_UNAVAILABLE = 'MAIL_PUSH_TOKEN_UNAVAILABLE'

/** Connect's answer when it has no push topic, or Gmail refuses the topic: the operator's setup, alerted once a run. */
export const PUSH_TOPIC_UNCONFIGURED = 'CONNECTOR_UPSTREAM_UNCONFIGURED'

/**
 * Connect's answers that mean Connect itself cannot serve this installation
 * now, whatever the mailbox: the family off, no usable key, a Connect without
 * the operation, or Connect not reachable. A cron run stops making watches
 * at the first one. A topic refusal is not one of them: Connect tells it
 * from an account's own refusal, and the run goes on with the other
 * mailboxes.
 */
const CONNECT_DOWN_CODES: ReadonlySet<string> = new Set([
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

let tagKeyCache: { secret: string | undefined; key: Buffer } | undefined

/**
 * What address tags are keyed with: a subkey (HKDF, its own label) of the
 * secret that seals the mailbox grants (MAIL_TOKEN_ENCRYPTION_KEY, else the
 * service-role key the legacy grants are sealed under, crypto.ts), so every
 * process tags an address alike. Without either a process keys its own tags
 * at random. The secret itself never keys anything else here.
 */
function tagKey(env: Env = process.env): Buffer {
  const secret = env.MAIL_TOKEN_ENCRYPTION_KEY?.trim() || env.SUPABASE_SERVICE_ROLE_KEY || undefined
  if (!tagKeyCache || tagKeyCache.secret !== secret) {
    tagKeyCache = {
      secret,
      key: secret ? Buffer.from(hkdfSync('sha256', secret, '', 'accounted:mail-push/address-tag', 32)) : randomBytes(32),
    }
  }
  return tagKeyCache.key
}

/**
 * An address as the logs may carry it: 16 hex of its HMAC under tagKey,
 * never the address. Keyed, so a log reader cannot test a guessed address
 * against it without the secret.
 */
export function pushAddressTag(address: string, env: Env = process.env): string {
  return createHmac('sha256', tagKey(env)).update(address.trim().toLowerCase()).digest('hex').slice(0, 16)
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
  /** Connect's push topic is missing or refused (PUSH_TOPIC_UNCONFIGURED): the operator's setup. */
  | { outcome: 'not_set_up'; code: string }
  /** Connect cannot serve this installation now (CONNECT_DOWN_CODES). */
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
      if (error.code === PUSH_TOPIC_UNCONFIGURED) return { outcome: 'not_set_up', code: error.code }
      if (CONNECT_DOWN_CODES.has(error.code)) return { outcome: 'unavailable', code: error.code }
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

/** Rounds reconcileWatch takes before it leaves the rest to the cron. */
const RECONCILE_ROUNDS = 3

/**
 * Bring the mailbox's watch in line with its consent as it stands now, not
 * as it stood when someone asked: with consent, a watch is made (or
 * renewed); without, a live one is stopped. Read again after acting, and
 * acted on again when the consent changed meanwhile, so of a consent given
 * and taken back in quick succession the later decision wins, whichever
 * task finishes last. Nothing for a mailbox the company does not have, or
 * one that is not an active Gmail grant.
 */
export async function reconcileWatch(
  service: SupabaseClient,
  params: { companyId: string; connectionId: string },
  deps: MailPushDeps = {},
): Promise<'watching' | 'stopped' | 'none' | 'failed'> {
  let result: 'watching' | 'stopped' | 'none' | 'failed' = 'none'
  let actedOn: boolean | null = null
  for (let round = 0; round < RECONCILE_ROUNDS; round++) {
    const held = await readerWatchOf(service, params.companyId, params.connectionId)
    if (!held) return result
    const wanted = held.consented && held.connection.provider === 'gmail' && held.connection.status === 'active'
    if (wanted === actedOn) return result
    actedOn = wanted
    if (wanted) {
      const outcome = await startWatch(service, held.connection, deps)
      result = outcome.outcome === 'watching' ? 'watching' : 'failed'
    } else {
      const outcome = await stopWatch(service, params, deps)
      result = outcome === 'stopped' || outcome === 'shared' ? 'stopped' : outcome === 'none' ? 'none' : 'failed'
    }
  }
  return result
}

/**
 * After the consent to automatic reading changed (index.ts: PUT
 * /connections/reader, or the OAuth callback that connected a new mailbox):
 * the watch follows the consent, after the answer, so
 * the person is not kept waiting on Google (reconcileWatch: the consent as
 * it then stands decides, not `on`). A failure only leaves the cron to try
 * again, or the watch to end by itself. Nothing while push is off.
 */
export function afterConsentChange(
  service: SupabaseClient,
  params: { companyId: string; connectionId: string; on: boolean },
  deps: MailPushDeps = {},
): void {
  if (!gmailPushEnabled()) return
  after(async () => {
    try {
      const outcome = await reconcileWatch(service, { companyId: params.companyId, connectionId: params.connectionId }, deps)
      log.info('mail watch after a consent change', { companyId: params.companyId, connectionId: params.connectionId, asked: params.on, outcome })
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
  /** Mailboxes whose watch could not be made this run, for reasons of their own. */
  failed: number
  /** Mailboxes Connect answered with PUSH_TOPIC_UNCONFIGURED (alerted once a run). */
  notSetUp: number
  /** Why no more watches were tried this run (CONNECT_DOWN_CODES); null when none stopped it. */
  stopped: string | null
}

/**
 * The cron's part: every consented mailbox of the switched-on companies (or
 * of every company) without a live watch, or whose watch ends within
 * WATCH_RENEW_WITHIN_MS, gets one, at most MAX_WATCHES_PER_RUN a run, in
 * renewalOrder: the watch that ends soonest first, then the mailboxes
 * without one, taken in turn from run to run, so mailboxes whose watch keeps
 * failing never hold the others back. A mailbox inside a wait (paused,
 * rate-limited) is left until the reader may read it again. A mailbox's own
 * refusal, and Connect's push topic missing or refused, never stop the
 * others (the topic is alerted once a run); only Connect itself being
 * unavailable (CONNECT_DOWN_CODES) ends the pass.
 */
export async function renewWatches(
  service: SupabaseClient,
  run: { companyIds: ReaderCompanies; deadlineAt: number; log: Logger },
  deps: MailPushDeps = {},
): Promise<WatchRenewalSummary> {
  const now = deps.now ?? Date.now
  const summary: WatchRenewalSummary = { watched: 0, failed: 0, notSetUp: 0, stopped: null }
  let calls = 0
  // Every company: one read of the consented mailboxes, never a read per company.
  const groups: Array<{ companyId: string | null; list: () => Promise<ReadableMailbox[]> }> =
    run.companyIds === 'all'
      ? [{ companyId: null, list: () => listAllReadableMailboxes(service, { withWatch: true }) }]
      : run.companyIds.map((companyId) => ({ companyId, list: () => listReadableMailboxes(service, companyId, { withWatch: true }) }))
  for (const { companyId: listed, list } of groups) {
    let mailboxes
    try {
      mailboxes = renewalOrder(await list(), now())
    } catch (error) {
      run.log.warn('mail watch renewal could not list the mailboxes', {
        companyId: listed,
        reason: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    for (const mailbox of mailboxes) {
      const companyId = mailbox.connection.company_id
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
        run.log.info('mail watches not made: Connect is not available now', { code: result.code })
        return summary
      }
      if (result.outcome === 'not_set_up') {
        summary.notSetUp += 1
        if (summary.notSetUp === 1) {
          run.log.error('mail push topic missing or refused at Connect: watches cannot be made', { code: result.code, alert: true })
        }
        continue
      }
      summary.failed += 1
      run.log.warn('mail watch not made for a mailbox', { companyId, connectionId: mailbox.connection.id, code: result.code })
    }
  }
  return summary
}

/** How often the cron runs: the step the mailboxes without a watch are taken in turn by. */
export const RENEWAL_TURN_MS = 15 * 60 * 1000

/**
 * The order watches are made in: the watches that end soonest first (they
 * worked, and a renewal moves them out of the way for days), then the
 * mailboxes without one, by id, starting MAX_WATCHES_PER_RUN further along
 * every cron run and wrapping round. A failed watch records nothing, so
 * without the turn the same failing mailboxes would come first every run and
 * the rest would wait behind them; with it each gets its turn within
 * ceil(mailboxes / MAX_WATCHES_PER_RUN) runs.
 */
export function renewalOrder(mailboxes: readonly ReadableMailbox[], now: number): ReadableMailbox[] {
  const watched = mailboxes
    .filter((m) => m.watchExpiresAt)
    .sort((a, b) => (a.watchExpiresAt ?? '').localeCompare(b.watchExpiresAt ?? ''))
  const unwatched = mailboxes.filter((m) => !m.watchExpiresAt).sort((a, b) => a.connection.id.localeCompare(b.connection.id))
  const start = unwatched.length === 0 ? 0 : (Math.floor(now / RENEWAL_TURN_MS) * MAX_WATCHES_PER_RUN) % unwatched.length
  return [...watched, ...unwatched.slice(start), ...unwatched.slice(0, start)]
}

export interface PushReadRun {
  service: SupabaseClient
  /** The mailboxes this announcement marked (markPushed): their read is its to start. */
  targets: ReadonlyArray<{ id: string; companyId: string }>
  services: Partial<ReceivedMailServices> | null
  deadlineAt: number
  log: Logger
}

export interface PushReadDeps {
  reader?: MailReaderDeps
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** How long until a marked mailbox may be read: 0 now, null never in this run (it waits for its Retry-After or pause). */
function msUntilDue(state: PushState, now: number): number | null {
  if (state.nextReadAt && Date.parse(state.nextReadAt) > now) return null
  const sinceLast = state.lastAttemptAt ? now - Date.parse(state.lastAttemptAt) : Infinity
  const spacing = Math.max(0, PUSH_MIN_INTERVAL_MS - sinceLast)
  const held = state.leaseUntil && Date.parse(state.leaseUntil) > now ? PUSH_HELD_POLL_MS : 0
  return Math.max(spacing, held)
}

/**
 * Read the mailboxes this announcement marked, through the mail reader (the
 * same read and lease as the cron's), once each, as soon as each is due: no
 * sooner than PUSH_MIN_INTERVAL_MS after its last read started, and when no
 * other run holds it (looked at again every PUSH_HELD_POLL_MS). A mark some
 * read's claim cleared meanwhile is covered and needs nothing more. A
 * mailbox inside a wait, or one not due before the run's time is up, keeps
 * its mark for the next announcement or the cron.
 */
export async function readPushedMailboxes(run: PushReadRun, deps: PushReadDeps = {}): Promise<MailReaderSummary[]> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const passes: MailReaderSummary[] = []
  let pending = [...run.targets]
  while (pending.length > 0) {
    const states = await pushStates(run.service, pending)
    const due: typeof pending = []
    let wait = Infinity
    const still: typeof pending = []
    for (const target of pending) {
      const state = states.get(target.id)
      // No mark: a read claimed after it was made, and covered it.
      if (!state?.pendingAt) continue
      const ms = msUntilDue(state, now())
      if (ms === null) continue
      if (ms === 0) due.push(target)
      else {
        still.push(target)
        wait = Math.min(wait, ms)
      }
    }
    if (due.length > 0) {
      if (run.deadlineAt - now() < PUSH_READ_ROOM_MS) return passes
      const passStart = now()
      const summary = await runMailReader(
        {
          service: run.service,
          companyIds: [...new Set(due.map((t) => t.companyId))],
          services: run.services,
          deadlineAt: run.deadlineAt,
          log: run.log,
          mailboxIds: new Set(due.map((t) => t.id)),
          push: true,
        },
        deps.reader,
      )
      passes.push(summary)
      if (summary.skipped || summary.stopped) return passes
      // A due mailbox some run claimed since the pass began is done: a mark
      // made after that claim is the announcement's that made it. One another
      // run held all along is looked at again.
      let held: typeof due = []
      if (summary.held > 0) {
        const after = await pushStates(run.service, due)
        held = due.filter((target) => {
          const state = after.get(target.id)
          return state?.pendingAt && !(state.lastAttemptAt && Date.parse(state.lastAttemptAt) >= passStart)
        })
      }
      pending = [...still, ...held]
      continue
    }
    if (still.length === 0) return passes
    if (now() + wait + PUSH_READ_ROOM_MS > run.deadlineAt) return passes
    await sleep(wait)
    pending = still
  }
  return passes
}
