/**
 * The mail reader: received mail from a connected Gmail mailbox, read on a
 * schedule through Accounted Connect's mail family and filed into the
 * Inkorg through the mailbox door.
 *
 * Dark by default, behind three locks. It reads nothing unless the company is
 * switched on (company feature `mail_reader`: MAIL_READER_COMPANY_IDS, `*`
 * for every company, or an enabled company_features row), then only a
 * mailbox whose owner consented to automatic reading (reader_consented_at:
 * given by connecting a new mailbox, or with the switch on Vägar in) and is
 * still a member of the live company (mail-reader-state.ts,
 * consentStillStands), and Connect answers nothing while its own switch
 * (MAIL_FAMILY_ENABLED) is off.
 * With no company switched on the cron reads no table beyond the switch and
 * calls nothing. With every company switched on it reads the consented
 * mailboxes themselves, in one read (listAllReadableMailboxes), never a
 * list of companies.
 *
 * One run, per consented mailbox of a switched-on company, the one tried
 * longest ago first (every claim stamps the attempt, so a mailbox the run
 * did not reach goes first next run, and none waits behind the others for
 * good):
 *
 *   1. Claim the mailbox (mail-reader-state.ts, a lease and the attempt's
 *      time), so two runs never read it at once. A mailbox whose wait has
 *      not passed, or whose company is short of Inkorg quota, waits.
 *   2. A Google access token from the stored grant (connections.ts,
 *      getAccessToken: the hunt's refresh code), sent to Connect for this
 *      call only.
 *   3. `messages` from the stored cursor, or from a day on the first read:
 *      envelopes only. Connect reads no body for them and copies nothing.
 *   4. Choose from the envelope alone (envelope-triage.ts,
 *      isBusinessDocumentMail), and leave out what the mailbox door already
 *      handled (an arrival records it).
 *   5. `fetch` the chosen, new mails only, at most MAIL_FETCH_MAX and no
 *      more than the Inkorg quota leaves room for at a time: Connect copies
 *      those and no other, and answers per mail a short-lived link or why
 *      there is none. A mail that is not chosen is never fetched, so its
 *      body is never read.
 *   6. Download each copy, from Connect's storage origin only, checked
 *      against the size and sha256 Connect named, and file it through the
 *      Inkorg's fileReceivedMail as the mailbox door, while the company
 *      keeps a reserve of its Inkorg quota for the other doors. A mail that
 *      fails MAX_ATTEMPTS scheduled runs (its fetch, download or filing) is
 *      recorded as not filed (an arrival the Inkorg shows) and passed, at
 *      once when Connect says asking again cannot help.
 *   7. Acknowledge every message of the answer, chosen or not, so Connect
 *      deletes the copies it made.
 *   8. Store nextCursor only when every chosen mail was handled. Otherwise
 *      the next run reads the same answer again and fetches again, and what
 *      was handled is left out without a fetch.
 *
 * Bounds: at most MAX_LISTED_PER_MAILBOX messages per mailbox per run, small
 * pages, no step started that could run past the run's deadline, and no
 * mailbox begun without the time to file from it (MAILBOX_ROOM_MS). A
 * mailbox that is not caught up (from the oldest open fiscal year) reads its
 * new mail first and one page of the older mail after it, at most
 * MAX_CATCH_UPS catch-ups are under way at once, and older mail leaves the
 * working day's new mail a share of the Inkorg quota (NEW_MAIL_DAY_RESERVE),
 * so that mail does not wait for a catch-up. Connect answers
 * CONNECTOR_RATE_LIMITED both for one mailbox's own budget (a few calls a
 * minute) and for the whole key: the first waits that mailbox out and the run
 * goes on; KEY_LIMITED_AFTER refusals in a row, with no call answered between
 * them, can only be the key's and stop the run.
 *
 * Two callers. The cron reads every consented mailbox of the switched-on
 * companies, or of every company; while push is on (mail-push.ts) it leaves
 * a mailbox whose announcements demonstrably arrive to them and reads it at
 * most hourly (pushFallback). A push announcement reads only its own mailboxes
 * (mailboxIds). While push is on, every claim clears the mailbox's push mark
 * (push): the read that follows covers each announcement made before it.
 */
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  MAIL_FETCH_MAX,
  type MailCopy,
  type MailFetchFailure,
  type MailFetchFailureCode,
  type MailFetchResponse,
  type MailMessage,
  type MailMessagesRequest,
  type MailMessagesResponse,
} from '@accounted/connect-contract'
import { ConnectorCallError } from '@/lib/connect/instance/connector-fetch'
import { addDaysIso, stockholmWallTimeToUtc, todayIsoStockholm } from '@/lib/dates/iso'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'
import { isOutage } from '@/lib/errors/outage'
import { recordArrival } from '@/lib/intake/arrivals'
import {
  FILE_RECEIVED_MAIL_SERVICE,
  MAILBOX_READER_ACTOR,
  RECEIVED_MAIL_FROM_EML_SERVICE,
  receivedMailKeyProblem,
  type ReceivedMailDoor,
  type ReceivedMailFromEml,
  type ReceivedMailServices,
} from '@/lib/intake/received-mail'
import type { Logger } from '@/lib/logger'
import { inboxQuotaLeft } from '@/lib/rate-limits/inbox'
import { getAccessToken, type MailConnectionRow } from './connections'
import {
  MAIL_CONNECT_UNCONFIGURED,
  MAIL_TIMEOUT_MS,
  acknowledgeMailMessages,
  fetchMailCopies,
  listMailMessages,
  type MailConnectDeps,
} from './connect-mail'
import { isBusinessDocumentMail } from './envelope-triage'
import {
  claimMailbox,
  companyOwnerId,
  companyOwnerIds,
  completeBackfill,
  oldestOpenFiscalYearStart,
  restartBackfill,
  startBackfill,
  handledMessageIds,
  listAllReadableMailboxes,
  listReadableMailboxes,
  recordReadFailure,
  recordReadWait,
  releaseMailbox,
  saveNewMailRead,
  saveReadPosition,
  type ReadableMailbox,
  type ReaderCompanies,
} from './mail-reader-state'
import { canonicalOrigin } from './search-service'

/** The mailbox door, on every row a read mail becomes (lib/intake/received-mail.ts). */
export const MAILBOX_READER_DOOR: ReceivedMailDoor = {
  arrivalSource: 'mailbox',
  fetchedBy: MAILBOX_READER_ACTOR,
  historyActor: { type: 'system', id: MAILBOX_READER_ACTOR.label },
}

/** Messages one `messages` call asks for: a page Connect copies quickly. */
export const PAGE_LIMIT = 25
/** Messages listed per mailbox per run, chosen or not; the rest wait for the next run. */
export const MAX_LISTED_PER_MAILBOX = 100
/** `messages` calls per mailbox per run: the pages, a token refresh's retry and a cursor restart. Bounds a run of empty pages too. */
/**
 * Scheduled runs a chosen mail fails in before it is recorded as not filed
 * and passed. A read that an announcement started is no attempt: they come
 * several a minute, and an outage of some minutes would use up every one.
 */
export const MAX_ATTEMPTS = 3
/** What stands as the attempts at a mail the new mail pass gave up, more than it counts to: it keeps no list of what it handled. */
const GIVEN_UP = MAX_ATTEMPTS + 1
/** The first read starts this many days back, at the least: the catch-up starts at the oldest open fiscal year (backfillSince). */
export const FIRST_READ_LOOKBACK_DAYS = 30
/**
 * The furthest back the catch-up reads: eighteen months, the longest a
 * fiscal year may run (BFL 3 kap), so the oldest open year is read whole and
 * an old year left open by mistake does not send the reader years back.
 */
export const BACKFILL_MAX_DAYS = 548
/**
 * Catch-ups under way at once, and moved on in one run, at most. The others
 * wait their turn (a catch-up begins only while fewer are under way, one in
 * a paused mailbox, or with no room in its company's day, not counted), so
 * the catch-ups of many new mailboxes never take the run's time, or the AI's
 * pace, from every mailbox's new mail.
 */
export const MAX_CATCH_UPS = 10
/**
 * Messages a catch-up lists in one run: one page. Connect gives a mailbox a
 * few calls a minute (CONNECT_MAIL_RPM_BUDGET, 3), and the new mail pass
 * takes its share first.
 */
export const CATCH_UP_LISTED_PER_RUN = PAGE_LIMIT
/**
 * Until a mailbox is caught up, its own stream is the catch-up, under way or
 * waiting its turn, and new mail would wait behind it. So each read first
 * lists the mail of this many days, newest first, from a listing of its own
 * (ReadPass new_mail), and the catch-up moves on only after it.
 */
export const NEW_MAIL_DAYS = 2
/** Messages the new mail pass lists: the newest page. */
export const NEW_MAIL_LISTED = PAGE_LIMIT
/** After Connect refused the cursor, the read starts again this many days before the newest mail the stream had passed. */
export const CURSOR_RESTART_MARGIN_DAYS = 2
/** The wait after a rate limit that named no Retry-After, or a filing that met an outage: one cron interval. */
export const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 15 * 60
/**
 * Connect's CONNECTOR_RATE_LIMITED refusals in a row, on as many mailboxes,
 * with no call answered between them, that stop the run: one mailbox's own
 * budget never refuses another mailbox, so that is the key's limit, which
 * every other mailbox would meet too.
 */
export const KEY_LIMITED_AFTER = 2
/**
 * How long a mailbox Connect cannot read for us (another account's token, no
 * mailbox) is left before it is tried again. An hour: the refusal may be a
 * passing fault at the provider, and one that stands costs a call an hour,
 * fewer than a mailbox that is read.
 */
export const READER_PAUSE_MS = 60 * 60 * 1000
/**
 * The Inkorg quota (lib/rate-limits/inbox.ts: 30 a minute, 500 a day, per
 * company) is shared with uploads, the intake address and WhatsApp. The reader
 * leaves at least this much of it to them, and waits otherwise.
 */
export const DAY_QUOTA_RESERVE = 150
export const MINUTE_QUOTA_RESERVE = 10
/**
 * What a catch-up leaves of the day's quota beside DAY_QUOTA_RESERVE, until
 * NEW_MAIL_DAY_ENDS: a busy mailbox's day of new mail. A catch-up files for
 * days on end and at night too, so without it the reader's share would be
 * spent before the day's mail came, and that mail would wait for midnight.
 */
export const NEW_MAIL_DAY_RESERVE = 150
/** When the working day's mail has come (Stockholm): from here a catch-up may file what is left of the day. */
export const NEW_MAIL_DAY_ENDS = '18:00'
/** The largest message downloaded: Gmail's own limit for a received mail. */
export const MAX_MESSAGE_BYTES = 50 * 1024 * 1024
/** One download of a message from Connect's copy. */
export const DOWNLOAD_TIMEOUT_MS = 30_000
/** Time left that starting one filing needs: its download, and the Inkorg's reading up to the run's model deadline. */
const FILING_ROOM_MS = DOWNLOAD_TIMEOUT_MS + 30_000
/**
 * Time left that beginning a mailbox needs: a page call as it usually goes,
 * and a mail of that page fetched and filed. Begun later, a mailbox would be
 * listed and its mail left waiting, and still count as tried: it would come
 * last in the next run too, and the one after.
 */
export const MAILBOX_ROOM_MS = 10_000 + MAIL_TIMEOUT_MS.fetch + FILING_ROOM_MS
/** Connect's answer for a mail it did not reach in a `fetch`: not about the mail, so it is no attempt. */
const NOT_FETCHED: MailFetchFailureCode = 'CONNECTOR_MAIL_NOT_FETCHED'

/**
 * Connect's answers that mean the family is not open to this installation
 * at all: switched off at Connect (MAIL_FAMILY_ENABLED), the key lacks the
 * `mail` scope, or there is no usable key. The run stops at the first one,
 * reads nothing more and records nothing on the mailbox.
 */
const FAMILY_OFF_CODES: ReadonlySet<string> = new Set([
  'CONNECTOR_UPSTREAM_DISABLED',
  'CONNECTOR_SCOPE_MISSING',
  'CONNECTOR_KEY_INVALID',
  'CONNECTOR_KEY_MISSING',
  'CONNECTOR_KEY_SUSPENDED',
  'CONNECTOR_CONTRACT_VERSION_UNSUPPORTED',
  MAIL_CONNECT_UNCONFIGURED,
])

/** Connect's refusals that mean it cannot read this mailbox for us; the reader pauses it, the shared status stays. */
const PAUSE_CODES: ReadonlySet<string> = new Set(['CONNECTOR_MAIL_RECONNECT_REQUIRED', 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND'])

/** The reader's own codes in reader_last_error_code and on a mail it gave up, beside Connect's. */
export const READER_CODES = {
  tokenUnavailable: 'MAIL_READER_TOKEN_UNAVAILABLE',
  downloadFailed: 'MAIL_READER_DOWNLOAD_FAILED',
  downloadIntegrity: 'MAIL_READER_DOWNLOAD_INTEGRITY',
  downloadOrigin: 'MAIL_READER_DOWNLOAD_ORIGIN',
  fetchMissing: 'MAIL_READER_FETCH_MISSING',
  filingFailed: 'MAIL_READER_FILING_FAILED',
  unkeyable: 'MAIL_READER_MESSAGE_ID_UNKEYABLE',
  tooLarge: 'MAIL_READER_MESSAGE_TOO_LARGE',
  unreadable: 'MAIL_READER_MESSAGE_UNREADABLE',
} as const

export interface MailReaderSummary {
  /** Why nothing was read at all; absent when the run read. */
  skipped?: 'no_company' | 'no_inkorg'
  companies: number
  mailboxes: number
  /** Mailboxes another run held. */
  held: number
  /** Mailboxes still inside a wait (Retry-After, pause, or the company's Inkorg quota). */
  waiting: number
  /** Mailboxes left to their announcements this run (the cron while push is on, pushFallback). */
  watched: number
  listed: number
  chosen: number
  /** Chosen mails the mailbox door had already handled: left out without a download. */
  alreadyHandled: number
  filed: number
  /** Chosen mails not filed this run (download, filing, quota or time); read again next run. */
  notFiled: number
  /** Chosen mails given up and recorded as not filed (never fileable, or MAX_ATTEMPTS runs failed). */
  givenUp: number
  acknowledged: number
  /** Mailboxes paused because Connect cannot read them for us. */
  paused: number
  /** Mailboxes whose read failed on our side (a database read or write); the next run tries again. */
  errors: number
  /** The code that stopped the whole run (the family off, the key rate-limited, a download origin); null when none did. */
  stopped: string | null
}

export interface MailReaderDeps {
  now?: () => number
  connect?: MailConnectDeps
  /** The storage origin the copies' links must be on; defaults to GNUBOK_CONNECT_MAIL_COPIES_ORIGIN. */
  mailCopiesOrigin?: string | null
  /** The download of a message's copy. */
  fetch?: typeof fetch
  accessToken?: (
    service: SupabaseClient,
    connection: MailConnectionRow,
    options: { refresh?: boolean },
  ) => Promise<string | null>
}

export interface MailReaderRun {
  service: SupabaseClient
  /** The companies the mail_reader switch names, in order, or every company (`*`). */
  companyIds: ReaderCompanies
  /** The Inkorg's services (the invoice-inbox extension's registry entry); null when the extension is off. */
  services: Partial<ReceivedMailServices> | null
  /** Epoch ms no step may still be running past. */
  deadlineAt: number
  log: Logger
  /** Only these mailboxes (connection ids), for a push; every consented mailbox of the companies when absent. */
  mailboxIds?: ReadonlySet<string>
  /** Push is on: each claim also clears the mailbox's push mark, the read covering every announcement made before it. */
  push?: boolean
  /**
   * While push is on, the cron's fallback. A mailbox is left to its
   * announcements, read here only every `intervalMs`, while all of these
   * hold: a live watch, a verified announcement within `pushSeenWithinMs`
   * (announcements demonstrably arrive), no announcement waiting uncovered,
   * and a last read that ended well, within `intervalMs`. Any of them
   * missing, it is read every run as before. Null or absent reads every
   * mailbox, and no push column is read.
   */
  pushFallback?: { intervalMs: number; pushSeenWithinMs: number } | null
}

/** What became of one chosen mail. */
type Filing =
  | { kind: 'filed' }
  /** Can never be filed: give it up now. */
  | { kind: 'never'; code: string }
  /** Failed this time: an attempt. With waitSec, the next is made no sooner. */
  | { kind: 'failed'; code: string; waitSec?: number }
  /** The Inkorg's quota: wait, no attempt. */
  | { kind: 'quota'; retryAfterSec: number }
  /** The link is not Connect's: stop the run, no attempt. */
  | { kind: 'origin' }

function emptySummary(): MailReaderSummary {
  return {
    companies: 0,
    mailboxes: 0,
    held: 0,
    waiting: 0,
    watched: 0,
    listed: 0,
    chosen: 0,
    alreadyHandled: 0,
    filed: 0,
    notFiled: 0,
    givenUp: 0,
    acknowledged: 0,
    paused: 0,
    errors: 0,
    stopped: null,
  }
}

/**
 * The first day a read asks for when it has no cursor: a margin before the
 * newest mail its stream had passed, or before the last good read when it
 * had passed none (Connect refused the cursor, or a restart never finished),
 * else FIRST_READ_LOOKBACK_DAYS back. A mail read again costs nothing: what
 * the door handled is left out without a download.
 */
export function readSince(anchor: string | null, now: number): string {
  if (anchor) return addDaysIso(todayIsoStockholm(new Date(anchor)), -CURSOR_RESTART_MARGIN_DAYS)
  return addDaysIso(todayIsoStockholm(new Date(now)), -FIRST_READ_LOOKBACK_DAYS)
}

/**
 * The first day the catch-up reads a mailbox from: the start of the
 * company's oldest open fiscal year, so the books being kept get the
 * invoices, receipts and letters of the whole year, not only of the last
 * month. Never further back than BACKFILL_MAX_DAYS, never later than
 * FIRST_READ_LOOKBACK_DAYS back (a year that began this week still reads a
 * month), and FIRST_READ_LOOKBACK_DAYS back when no year is open.
 */
export function backfillSince(fiscalYearStart: string | null, now: number): string {
  const today = todayIsoStockholm(new Date(now))
  const latest = addDaysIso(today, -FIRST_READ_LOOKBACK_DAYS)
  if (!fiscalYearStart || !ISO_DATE_RE.test(fiscalYearStart)) return latest
  const earliest = addDaysIso(today, -BACKFILL_MAX_DAYS)
  if (fiscalYearStart < earliest) return earliest
  return fiscalYearStart < latest ? fiscalYearStart : latest
}

/** What is left for a catch-up of its company's day: under the other doors' reserve, and the new mail's while the working day lasts. */
function catchUpDayRoom(dayLeft: number, now: number): number {
  const dayEnds = stockholmWallTimeToUtc(todayIsoStockholm(new Date(now)), NEW_MAIL_DAY_ENDS).getTime()
  return dayLeft - DAY_QUOTA_RESERVE - (now < dayEnds ? NEW_MAIL_DAY_RESERVE : 0)
}

/** An instant that has come, else none: a mail dated ahead, as an imported one may be, is no mark. A restart from there would find nothing. */
function come(at: string | null, now: number): string | null {
  return at !== null && Date.parse(at) <= now ? at : null
}

/** The later of two instants, either missing. */
function later(a: string | null, b: string | null): string | null {
  if (!a) return b
  if (!b) return a
  return Date.parse(b) > Date.parse(a) ? b : a
}

/**
 * Where Connect's mail copies are served: its storage's signed-link path for
 * the private `mail-copies` bucket. Connect signs the links in its own
 * Supabase Storage (a copy can be tens of megabytes, more than a function
 * may answer), so the link is on the storage origin, not Connect's.
 */
const MAIL_COPIES_PATH_PREFIX = '/storage/v1/object/sign/mail-copies/'

/**
 * The storage origin Connect's mail copies come from:
 * GNUBOK_CONNECT_MAIL_COPIES_ORIGIN, https only, origin only. Unset or
 * malformed answers null, and every download is refused.
 */
export function mailCopiesOrigin(raw: string | undefined = process.env.GNUBOK_CONNECT_MAIL_COPIES_ORIGIN): string | null {
  const value = raw?.trim()
  if (!value) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return null
    return url.origin
  } catch {
    // A value that does not parse configures no origin: every download is refused.
    return null
  }
}

/** Whether a copy's link is on the configured storage origin and the mail-copies signed path, with no credentials in it. */
export function isMailCopyLink(link: string | null | undefined, allowedOrigin: string | null): boolean {
  if (!link || !allowedOrigin) return false
  try {
    const url = new URL(link)
    return url.origin === allowedOrigin && !url.username && !url.password && url.pathname.startsWith(MAIL_COPIES_PATH_PREFIX)
  } catch {
    // A link that does not parse is not a mail copy's link, so it is refused.
    return false
  }
}

/** The body, read no further than `max` bytes; null when it is longer. */
async function readCapped(response: Response, max: number): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array(await response.arrayBuffer())
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * The message's .eml from Connect's copy, refused unless the link is on the
 * mail copies' storage origin (`allowedOrigin`) and their signed path
 * (isMailCopyLink), and the bytes are exactly the `size` whose sha256
 * Connect named. No redirect is followed and nothing of ours is sent with it.
 */
export async function downloadMessage(
  message: Pick<MailCopy, 'downloadUrl' | 'size' | 'sha256'>,
  allowedOrigin: string | null,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; bytes: ArrayBuffer } | { ok: false; code: string }> {
  if (!isMailCopyLink(message.downloadUrl, allowedOrigin)) return { ok: false, code: READER_CODES.downloadOrigin }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
  try {
    const response = await fetchImpl(message.downloadUrl, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok) return { ok: false, code: READER_CODES.downloadFailed }
    const bytes = await readCapped(response, message.size)
    if (!bytes || bytes.byteLength !== message.size) return { ok: false, code: READER_CODES.downloadIntegrity }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (sha256 !== message.sha256) return { ok: false, code: READER_CODES.downloadIntegrity }
    const buffer = new ArrayBuffer(bytes.byteLength)
    new Uint8Array(buffer).set(bytes)
    return { ok: true, bytes: buffer }
  } catch {
    return { ok: false, code: READER_CODES.downloadFailed }
  } finally {
    clearTimeout(timer)
  }
}

/** How long a Gmail watch lasts (users.watch: seven days). */
export const GMAIL_WATCH_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000

/** A push this soon after a watch began is the watch announcing itself, not new mail. */
export const WATCH_START_ANNOUNCEMENT_MS = 60_000

/**
 * Whether the cron may leave this mailbox to its announcements this run
 * (MailReaderRun.pushFallback): a live watch, a verified announcement within
 * `pushSeenWithinMs`, none waiting uncovered, and a last read that ended well,
 * within `intervalMs`. One that failed, was put off or was cut short left
 * unread what it was announced for, and its claim cleared the mark. A wrong
 * push audience or a broken subscription stops the announcements, so within
 * `pushSeenWithinMs` the mailbox is read every run again.
 */
export function leftToPush(
  mailbox: Pick<ReadableMailbox, 'watchExpiresAt' | 'lastPushAt' | 'pushPendingAt' | 'nextReadAt' | 'lastAttemptAt' | 'lastReadAt'>,
  fallback: { intervalMs: number; pushSeenWithinMs: number },
  now: number,
): boolean {
  const since = (at: string | null | undefined): number | null => (at ? now - Date.parse(at) : null)
  if (!mailbox.watchExpiresAt || Date.parse(mailbox.watchExpiresAt) <= now) return false
  const pushAge = since(mailbox.lastPushAt)
  if (pushAge === null || pushAge > fallback.pushSeenWithinMs) return false
  // Gmail announces a watch's own start at once, so a push that came within
  // a minute of the watch beginning proves nothing about new mail arriving.
  // A watch lasts GMAIL_WATCH_LIFETIME_MS, so it began that long before it ends.
  const watchStartedAt = Date.parse(mailbox.watchExpiresAt) - GMAIL_WATCH_LIFETIME_MS
  if (mailbox.lastPushAt && Date.parse(mailbox.lastPushAt) - watchStartedAt < WATCH_START_ANNOUNCEMENT_MS) return false
  if (mailbox.pushPendingAt || mailbox.nextReadAt) return false
  const readAge = since(mailbox.lastReadAt)
  const attemptAge = since(mailbox.lastAttemptAt)
  // The last attempt is the last good read: that one ended after its claim.
  return readAge !== null && attemptAge !== null && readAge <= attemptAge && readAge < fallback.intervalMs
}

/** Run the reader over the switched-on companies' consented mailboxes. */
export async function runMailReader(run: MailReaderRun, deps: MailReaderDeps = {}): Promise<MailReaderSummary> {
  const summary = emptySummary()
  const now = deps.now ?? Date.now
  const { service, log } = run
  if (run.companyIds !== 'all' && run.companyIds.length === 0) return { ...summary, skipped: 'no_company' }

  // Without the Inkorg there is nothing to file into, so nothing is read.
  const fileMail = run.services?.[FILE_RECEIVED_MAIL_SERVICE]
  const readEml = run.services?.[RECEIVED_MAIL_FROM_EML_SERVICE]
  if (!fileMail || !readEml) return { ...summary, skipped: 'no_inkorg' }

  const accessToken =
    deps.accessToken ??
    ((client: SupabaseClient, connection: MailConnectionRow, options: { refresh?: boolean }) =>
      getAccessToken(client, connection, canonicalOrigin(), options))
  // A copy's link must be on the mail copies' storage origin and signed path.
  const connectOrigin = deps.mailCopiesOrigin !== undefined ? deps.mailCopiesOrigin : mailCopiesOrigin()

  // Every consented mailbox of every switched-on company (or the ones a push
  // names), the one tried longest ago first, so a stuck mailbox never goes
  // first every run. The push columns are read only for the cron's fallback.
  const fallback = run.pushFallback ?? null
  const queue: Array<{ companyId: string; ownerId: string; mailbox: ReadableMailbox }> = []
  if (run.companyIds === 'all') {
    // Every company: the consented mailboxes in one read, their owners in a few more.
    try {
      const mailboxes =
        fallback !== null ? await listAllReadableMailboxes(service, { withWatch: true }) : await listAllReadableMailboxes(service)
      const owners = await companyOwnerIds(service, mailboxes.map((m) => m.connection.company_id))
      const skipped = new Set<string>()
      for (const mailbox of mailboxes) {
        const companyId = mailbox.connection.company_id
        const ownerId = owners.get(companyId)
        if (!ownerId) {
          skipped.add(companyId)
          continue
        }
        if (run.mailboxIds && !run.mailboxIds.has(mailbox.connection.id)) continue
        queue.push({ companyId, ownerId, mailbox })
      }
      summary.companies = owners.size
      if (skipped.size > 0) log.warn('mail reader skipped companies without an owner, or archived', { companies: skipped.size })
    } catch (error) {
      summary.errors += 1
      log.error('mail reader could not list the mailboxes', error instanceof Error ? error : new Error(String(error)))
    }
  }
  for (const companyId of run.companyIds === 'all' ? [] : run.companyIds) {
    try {
      const ownerId = await companyOwnerId(service, companyId)
      if (!ownerId) {
        log.warn('mail reader skipped a company without an owner', { companyId })
        continue
      }
      summary.companies += 1
      const mailboxes =
        fallback !== null
          ? await listReadableMailboxes(service, companyId, { withWatch: true })
          : await listReadableMailboxes(service, companyId)
      for (const mailbox of mailboxes) {
        if (run.mailboxIds && !run.mailboxIds.has(mailbox.connection.id)) continue
        queue.push({ companyId, ownerId, mailbox })
      }
    } catch (error) {
      summary.errors += 1
      log.error('mail reader could not list a company\'s mailboxes', error instanceof Error ? error : new Error(String(error)), { companyId })
    }
  }
  queue.sort((a, b) => (a.mailbox.lastAttemptAt ?? '').localeCompare(b.mailbox.lastAttemptAt ?? ''))
  summary.mailboxes = queue.length

  const timeLeft = (): number => run.deadlineAt - now()
  // Companies short of Inkorg quota this run: their other mailboxes wait too.
  const quotaShort = new Set<string>()
  // Connect's rate-limit refusals since a call was last answered (KEY_LIMITED_AFTER).
  const pace = { limitedInARow: 0 }
  const waitsPast = (mailbox: ReadableMailbox, at: number): boolean => mailbox.nextReadAt !== null && Date.parse(mailbox.nextReadAt) > at
  // Whether a company's day has room for its catch-ups (catchUpDayRoom), read once a run. Without it a catch-up takes
  // no turn and holds no place: it goes on in the evening, or tomorrow. A day that cannot be read has none.
  const catchUpRoom = new Map<string, boolean>()
  const hasCatchUpRoom = async (companyId: string): Promise<boolean> => {
    let room = catchUpRoom.get(companyId)
    if (room === undefined) {
      const left = await inboxQuotaLeft(service, companyId, new Date(now()))
      room = left !== null && catchUpDayRoom(left.day, now()) > 0
      catchUpRoom.set(companyId, room)
    }
    return room
  }
  // Catch-ups: under way now (begun, not done, not waiting past the next run, as in a paused mailbox, and with room
  // today), and moved on this run (MAX_CATCH_UPS). A push names only some mailboxes, so only a run over every mailbox,
  // which sees them all, begins one.
  const nextRun = now() + DEFAULT_RATE_LIMIT_WAIT_SECONDS * 1000
  let catchUpsUnderWay = 0
  for (const { companyId, mailbox } of queue) {
    if (catchUpOf(mailbox) === 'running' && !waitsPast(mailbox, nextRun) && (await hasCatchUpRoom(companyId))) catchUpsUnderWay += 1
  }
  let catchUpsMoved = 0

  for (const { companyId, ownerId, mailbox } of queue) {
    // No mailbox is begun without the time to file from it: it goes first next run.
    if (timeLeft() < MAILBOX_ROOM_MS) break
    const catchUp = catchUpOf(mailbox)
    const catchUpTurn =
      catchUpsMoved < MAX_CATCH_UPS &&
      (catchUp === 'running' || (catchUp === 'due' && !run.mailboxIds && catchUpsUnderWay < MAX_CATCH_UPS)) &&
      (await hasCatchUpRoom(companyId))
    // A mailbox on push has its new mail read as it comes; a run comes to it only for its catch-up's turn.
    if (fallback !== null && !catchUpTurn && leftToPush(mailbox, fallback, now())) {
      summary.watched += 1
      continue
    }
    if (quotaShort.has(companyId) || waitsPast(mailbox, now())) {
      summary.waiting += 1
      continue
    }
    const { connection } = mailbox
    let lease: string | null = null
    let stop: string | null = null
    try {
      lease = await claimMailbox(service, connection, now(), { clearPushMark: run.push === true, catchUpDue: catchUp === 'due' })
      if (!lease) {
        summary.held += 1
        continue
      }
      const read: MailboxRead = {
        ...run,
        companyId,
        ownerId,
        mailbox,
        summary,
        timeLeft,
        now,
        accessToken,
        fileMail,
        readEml,
        connectOrigin,
        quotaShort,
        pace,
        deps,
      }
      // New mail first. Until a mailbox is caught up its own stream is behind: its newest mail is read from a
      // listing of its own (unless the catch-up begins now, newest first), on push too, since the claim cleared
      // the mark of any announcement still unread. The stream moves one page on only after it, while the
      // mailbox's few calls a minute at Connect were not spent on new mail: the catch-up on its turn, or, until
      // that begins, what the mailbox read before it.
      if (catchUp === 'done') {
        stop = await readMailbox(read, { kind: 'stream', catchUp: false, maxListed: MAX_LISTED_PER_MAILBOX }, passOutcome())
      } else {
        const newMail = passOutcome()
        if (catchUp === 'running' || !catchUpTurn) stop = await readMailbox(read, { kind: 'new_mail' }, newMail)
        const streamMoves = catchUpTurn || catchUp === 'due'
        if (!stop && streamMoves && !newMail.held && !newMail.fetched && timeLeft() >= MAIL_TIMEOUT_MS.messages) {
          if (catchUpTurn) catchUpsMoved += 1
          if (catchUpTurn && catchUp === 'due') catchUpsUnderWay += 1
          stop = await readMailbox(read, { kind: 'stream', catchUp: catchUpTurn, maxListed: CATCH_UP_LISTED_PER_RUN }, passOutcome())
        }
      }
    } catch (error) {
      // One mailbox's failure never costs the others their read.
      summary.errors += 1
      log.error('mail reader failed on a mailbox', error instanceof Error ? error : new Error(String(error)), {
        companyId,
        connectionId: connection.id,
      })
    } finally {
      if (lease) {
        try {
          await releaseMailbox(service, connection, lease)
        } catch (error) {
          log.warn('mail reader lease not given back; it runs out by itself', {
            companyId,
            connectionId: connection.id,
            reason: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
    if (stop) {
      // Once per run: what stopped it holds for the whole installation.
      summary.stopped = stop
      log.info('mail reader stopped for this run', { code: stop })
      break
    }
  }
  return summary
}

interface MailboxRead extends MailReaderRun {
  companyId: string
  ownerId: string
  mailbox: ReadableMailbox
  summary: MailReaderSummary
  timeLeft: () => number
  now: () => number
  accessToken: NonNullable<MailReaderDeps['accessToken']>
  fileMail: NonNullable<ReceivedMailServices[typeof FILE_RECEIVED_MAIL_SERVICE]>
  readEml: NonNullable<ReceivedMailServices[typeof RECEIVED_MAIL_FROM_EML_SERVICE]>
  connectOrigin: string | null
  quotaShort: Set<string>
  /** Connect's CONNECTOR_RATE_LIMITED refusals since a call was last answered, across the run's mailboxes. */
  pace: { limitedInARow: number }
  deps: MailReaderDeps
}

/** The first instant of the next Stockholm day, when the Inkorg's day quota starts again. */
function nextStockholmDay(now: number): number {
  return stockholmWallTimeToUtc(addDaysIso(todayIsoStockholm(new Date(now)), 1), '00:00').getTime()
}

/**
 * Where a mailbox's catch-up stands: done, running (its stream is the
 * catch-up), or due (it has not begun: the next run with one to spare
 * begins it).
 */
export function catchUpOf(mailbox: Pick<ReadableMailbox, 'backfillFrom' | 'backfillCompletedAt'>): 'done' | 'running' | 'due' {
  if (mailbox.backfillCompletedAt !== null) return 'done'
  return mailbox.backfillFrom !== null ? 'running' : 'due'
}

/** How a pass ended: on a failure or wait it recorded (nothing more is read this run), and whether it fetched copies. */
interface PassOutcome {
  held: boolean
  fetched: boolean
}
const passOutcome = (): PassOutcome => ({ held: false, fetched: false })

/** What one read of a mailbox does. */
type ReadPass =
  /**
   * The mailbox's own stream, from its stored cursor: its catch-up on its
   * turn (catchUp: begin one when it is due), else the mail it came to when
   * it was last read. Its position is stored page by page.
   */
  | { kind: 'stream'; catchUp: boolean; maxListed: number }
  /**
   * Until a mailbox is caught up: the newest mail, NEW_MAIL_DAYS back, from
   * a listing of its own. Only the attempts at a mail that fails are stored:
   * the stream's cursor, its mark and its held answer stay the stream's.
   * What it files the stream later leaves out, as any mail already handled,
   * and a mail it cannot file it tries on, by itself every other scheduled
   * run from MAX_ATTEMPTS on: to give one up that may yet be filed is the
   * stream's.
   */
  | { kind: 'new_mail' }

/**
 * One mailbox, while this run holds it, one pass (ReadPass). Answers the code
 * that must stop the whole run, or null, and how the pass ended in `ended`.
 */
async function readMailbox(read: MailboxRead, pass: ReadPass, ended: PassOutcome): Promise<string | null> {
  const { service, companyId, mailbox, summary, log, now } = read
  const { connection } = mailbox
  const newMail = pass.kind === 'new_mail'
  // Only a scheduled run counts the attempts at a mail (MAX_ATTEMPTS). A read an announcement started names its mailboxes.
  const scheduled = !read.mailboxIds
  const maxListed = newMail ? NEW_MAIL_LISTED : pass.maxListed
  // The new mail, and a stream behind it, read one page a run, short or not: the mailbox's calls at Connect are few.
  const onePage = maxListed <= PAGE_LIMIT
  // A page call per page, and room for one token refresh and one restart.
  const maxCalls = Math.ceil(maxListed / PAGE_LIMIT) + 2
  // The running state, written with every record. The attempts at a mail stand until the stream has stored the
  // answer it is in, so those of the new mail are kept while the stream moves on elsewhere.
  let failures = { ...mailbox.failures }
  let newestFiledAt = come(mailbox.newestFiledAt, now())
  // The mails of the held answer this reader already filed or gave up: a
  // mail the hunt met first keeps the hunt's arrival, so this is how a
  // re-read of the same answer knows not to file it again.
  let pageFiled = [...mailbox.pageFiled]
  // The held answer is the stream's: the new mail pass writes it back as it was.
  const held = () => ({ failures, pageFiled: newMail ? mailbox.pageFiled : pageFiled })
  const fail = (code: string, nextReadAt: number | null = null, onlyForGrant?: string) => {
    ended.held = true
    return recordReadFailure(service, connection, { code, now: now(), nextReadAt, ...held(), onlyForGrant })
  }
  const wait = (nextReadAt: number | null) => {
    ended.held = true
    return recordReadWait(service, connection, { nextReadAt, ...held() })
  }

  const firstToken = await read.accessToken(service, connection, {})
  if (!firstToken) {
    // A grant Google refused is parked (getAccessToken, the shared status);
    // a token endpoint that failed is tried again next run.
    await fail(READER_CODES.tokenUnavailable)
    return null
  }
  let token: string = firstToken

  let cursor = newMail ? null : mailbox.cursor
  // A stream behind its new mail (runMailReader): it leaves the day's new mail its share of the quota, and waits alone.
  let behind = !newMail && catchUpOf(mailbox) !== 'done'
  // The catch-up: a mailbox is read once from the start of the oldest open fiscal year (backfillSince),
  // its cursor let go, and again from where it stood (readSince) when Connect refuses its cursor. It keeps
  // its own first day through a cursor restart, and ends where Connect says no more mail waits. Only a
  // stream pass the run gave a catch-up to (runMailReader), or whose cursor was refused, moves it.
  let catchUpFrom = !newMail && pass.catchUp ? mailbox.backfillFrom : null
  if (!newMail && pass.catchUp && catchUpFrom === null) {
    const from = backfillSince(await oldestOpenFiscalYearStart(service, companyId), now())
    if (!(await startBackfill(service, connection, from))) return null
    catchUpFrom = from
    cursor = null
    failures = {}
    pageFiled = []
  }
  // Until the catch-up begins, the last read may be the new mail pass's, which says nothing of where the stream is.
  const firstDay = (): string => catchUpFrom ?? readSince(newestFiledAt ?? (behind ? null : mailbox.lastReadAt), now())
  let since: string | null = newMail ? addDaysIso(todayIsoStockholm(new Date(now())), -NEW_MAIL_DAYS) : cursor ? null : firstDay()
  let refreshed = false
  let restarted = false
  let listed = 0
  let calls = 0
  const seen = new Set<string>()
  /** Whether the Inkorg can key the mail by the provider's id as it is; one it cannot is never fetched, and never filed. */
  const keyable = (message: MailMessage): boolean => !receivedMailKeyProblem(MAILBOX_READER_DOOR.arrivalSource, message.id)

  /** Connect's copies of these mails, refreshing the token once when Connect says it was refused, as a listing does. */
  const fetchCopies = async (ids: string[]): Promise<(MailFetchResponse & { ok: true }) | { ok: false; code: string; retryAfterSeconds: number | null }> => {
    ended.fetched = true
    for (;;) {
      try {
        const answer = await fetchMailCopies(companyId, token, { mailbox: connection.id, provider: 'gmail', ids }, read.deps.connect)
        read.pace.limitedInARow = 0
        return { ok: true, ...answer }
      } catch (error) {
        if (!(error instanceof ConnectorCallError)) throw error
        if (error.code === 'CONNECTOR_MAIL_RECONNECT_REQUIRED' && !refreshed) {
          refreshed = true
          const fresh = await read.accessToken(service, connection, { refresh: true })
          if (!fresh) return { ok: false, code: READER_CODES.tokenUnavailable, retryAfterSeconds: null }
          token = fresh
          continue
        }
        log.warn('mail reader could not fetch copies', { companyId, connectionId: connection.id, code: error.code, status: error.status })
        return { ok: false, code: error.code, retryAfterSeconds: error.retryAfterSeconds ?? null }
      }
    }
  }

  while (listed < maxListed && calls < maxCalls && read.timeLeft() >= MAIL_TIMEOUT_MS.messages) {
    calls += 1
    const limit = Math.min(PAGE_LIMIT, maxListed - listed)
    const request: MailMessagesRequest = cursor
      ? { mailbox: connection.id, provider: 'gmail', cursor, limit }
      : { mailbox: connection.id, provider: 'gmail', since, limit }

    let page: MailMessagesResponse
    try {
      page = await listMailMessages(companyId, token, request, read.deps.connect)
      read.pace.limitedInARow = 0
    } catch (error) {
      if (!(error instanceof ConnectorCallError)) throw error
      const code = error.code
      if (FAMILY_OFF_CODES.has(code)) return code
      if (code === 'CONNECTOR_MAIL_RECONNECT_REQUIRED' && !refreshed) {
        // The contract's order: refresh once and ask again. A grant Google
        // refuses to refresh is parked by getAccessToken itself.
        refreshed = true
        const fresh = await read.accessToken(service, connection, { refresh: true })
        if (!fresh) {
          await fail(READER_CODES.tokenUnavailable)
          return null
        }
        token = fresh
        continue
      }
      if (PAUSE_CODES.has(code)) {
        // Google accepted the grant, Connect cannot read with it (a token for
        // another account, or no mailbox there): the reader's own pause, never
        // the shared status the hunt and Hem read. Written only over the grant
        // this run used, so a mailbox connected again meanwhile is not paused.
        summary.paused += 1
        await fail(code, now() + READER_PAUSE_MS, connection.encrypted_refresh_token)
        return null
      }
      if (code === 'CONNECTOR_MAIL_CURSOR_INVALID' && cursor && !restarted) {
        // What it stood in is gone (Gmail keeps its history for about a week): the mailbox is caught up from there.
        // One whose catch-up has not begun only reads on from there: its catch-up comes, and reads further back.
        restarted = true
        const from = firstDay()
        if (!behind || catchUpFrom !== null) {
          await restartBackfill(service, connection, from)
          catchUpFrom = from
          behind = true
        }
        cursor = null
        since = from
        continue
      }
      if (code === 'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED' || code === 'CONNECTOR_RATE_LIMITED') {
        const waitSeconds = error.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS
        await fail(code, now() + waitSeconds * 1000)
        // Connect's limit is this mailbox's own budget, or the key's when it
        // refuses mailbox after mailbox: only then would the others meet it too.
        return code === 'CONNECTOR_RATE_LIMITED' && keyLimited(read) ? code : null
      }
      log.warn('mail reader could not list a mailbox', { companyId, connectionId: connection.id, code, status: error.status })
      await fail(code)
      return null
    }

    listed += page.messages.length
    summary.listed += page.messages.length
    // Connect may list a message twice; it is read once per run.
    const fresh = page.messages.filter((message) => {
      if (seen.has(message.id)) return false
      seen.add(message.id)
      return true
    })
    const chosen = fresh.filter((message) => isBusinessDocumentMail(message.envelope, connection.email_address))
    summary.chosen += chosen.length
    // What the reader already handled is left out: no download, no second event.
    const handled = await handledMessageIds(service, companyId, chosen.map((message) => message.id))
    const filedBefore = new Set(pageFiled)
    const unhandled = chosen.filter((message) => !handled.has(message.id) && !filedBefore.has(message.id))
    summary.alreadyHandled += chosen.length - unhandled.length
    // What the new mail pass gave up stays out of it. What failed MAX_ATTEMPTS runs is tried on beside other new mail,
    // and by itself every other scheduled run: the reads between are the stream's, which such a mail would else stop.
    const waiting = newMail ? unhandled.filter((message) => failures[message.id] !== GIVEN_UP) : unhandled
    const streamsRun = newMail && waiting.every((message) => failures[message.id] === MAX_ATTEMPTS)
    if (streamsRun && scheduled) for (const { id } of waiting) failures[id] = MAX_ATTEMPTS - 1
    const toFile = streamsRun ? [] : waiting
    // Kept for this answer only: what it still holds of the earlier record, and what is filed now.
    const pageIds = new Set(page.messages.map((message) => message.id))
    const filedNow = pageFiled.filter((id) => pageIds.has(id))

    // The share of the Inkorg quota this page may use, leaving the reserve (behind the new mail its share too, catchUpDayRoom).
    let quotaRoom = Infinity
    let quotaWait: number | null = null
    if (toFile.length > 0) {
      const left = await inboxQuotaLeft(service, companyId, new Date(now()))
      if (!left) {
        quotaRoom = 0
      } else {
        const dayRoom = behind ? catchUpDayRoom(left.day, now()) : left.day - DAY_QUOTA_RESERVE
        quotaRoom = Math.max(0, Math.min(dayRoom, left.minute - MINUTE_QUOTA_RESERVE))
        if (dayRoom <= 0 && !behind) quotaWait = nextStockholmDay(now())
      }
    }

    let error: { code: string; nextReadAt: number | null } | null = null
    let waitFrom: { nextReadAt: number | null } | null = null
    let stopRun: string | null = null
    let pause: string | null = null
    // What Connect answered per chosen mail: a copy, or why there is none.
    const fetched = new Map<string, MailCopy | MailFetchFailure>()
    // A fetch that failed for reasons of its own: the mails after its ids wait for the next run.
    let fetchBroken = false
    for (const [index, message] of toFile.entries()) {
      const carry = () => {
        // Not tried this run: the cursor holds.
        summary.notFiled += toFile.length - index
      }
      if (quotaRoom <= 0) {
        // Behind the new mail it waits alone: that may still have room, here and in the company's other mailboxes.
        if (!behind) read.quotaShort.add(companyId)
        waitFrom ??= { nextReadAt: quotaWait }
        carry()
        break
      }
      if (read.timeLeft() < FILING_ROOM_MS) {
        waitFrom ??= { nextReadAt: null }
        carry()
        break
      }
      if (!fetched.has(message.id) && keyable(message)) {
        // The copies of the next chosen mails this page may still file: no other mail is ever copied.
        if (fetchBroken || read.timeLeft() < MAIL_TIMEOUT_MS.fetch + FILING_ROOM_MS) {
          waitFrom ??= { nextReadAt: null }
          carry()
          break
        }
        const ids = toFile.slice(index).filter(keyable).slice(0, Math.min(MAIL_FETCH_MAX, quotaRoom)).map((m) => m.id)
        const answer = await fetchCopies(ids)
        if (!answer.ok) {
          const { code } = answer
          if (FAMILY_OFF_CODES.has(code)) {
            stopRun = code
            waitFrom ??= { nextReadAt: null }
            carry()
            break
          }
          if (PAUSE_CODES.has(code)) {
            pause = code
            carry()
            break
          }
          if (code === READER_CODES.tokenUnavailable || code === 'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED' || code === 'CONNECTOR_RATE_LIMITED') {
            // Not the mails' fault: no attempt, and the page is read again when the wait is over.
            const waitSeconds = code === READER_CODES.tokenUnavailable ? null : (answer.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS)
            error ??= { code, nextReadAt: null }
            waitFrom ??= { nextReadAt: waitSeconds === null ? null : now() + waitSeconds * 1000 }
            // This mailbox's own budget, or the key's when it refuses mailbox after mailbox.
            if (code === 'CONNECTOR_RATE_LIMITED' && keyLimited(read)) stopRun = code
            carry()
            break
          }
          // Any other failure is an attempt for each mail it asked for, as a failed download is.
          for (const id of ids) fetched.set(id, { id, code, retryable: true })
          fetchBroken = true
        } else {
          for (const copy of answer.copies) fetched.set(copy.id, copy)
          for (const failure of answer.failures) fetched.set(failure.id, failure)
          // An id Connect answered neither way failed this time.
          for (const id of ids) if (!fetched.has(id)) fetched.set(id, { id, code: READER_CODES.fetchMissing, retryable: true })
        }
      }
      const outcome = fetched.get(message.id)
      if (outcome && !('downloadUrl' in outcome) && outcome.code === NOT_FETCHED) {
        // Connect ended its call before this mail: it and the rest wait for the next run.
        waitFrom ??= { nextReadAt: null }
        carry()
        break
      }
      let filing: Filing
      if (!keyable(message)) {
        filing = { kind: 'never', code: READER_CODES.unkeyable }
      } else if (outcome && 'downloadUrl' in outcome) {
        quotaRoom -= 1
        filing = await fileMessage(read, message, outcome)
      } else {
        // Connect made no copy: an attempt, or given up at once when asking again cannot help.
        const code = outcome?.code ?? READER_CODES.fetchMissing
        filing = outcome && !outcome.retryable ? { kind: 'never', code } : { kind: 'failed', code }
      }
      if (filing.kind === 'filed') {
        summary.filed += 1
        filedNow.push(message.id)
        continue
      }
      if (filing.kind === 'quota') {
        read.quotaShort.add(companyId)
        waitFrom ??= { nextReadAt: now() + filing.retryAfterSec * 1000 }
        carry()
        break
      }
      if (filing.kind === 'origin') {
        error ??= { code: READER_CODES.downloadOrigin, nextReadAt: null }
        stopRun = READER_CODES.downloadOrigin
        carry()
        break
      }
      const attempts = filing.kind === 'never' ? MAX_ATTEMPTS : (failures[message.id] ?? 0) + (scheduled ? 1 : 0)
      if (attempts > 0) failures[message.id] = newMail ? Math.min(attempts, MAX_ATTEMPTS) : attempts
      const givenUp = filing.kind === 'never' || (attempts >= MAX_ATTEMPTS && !newMail)
      if (givenUp && (await recordNotFiled(read, message, filing.code, attempts))) {
        // Recorded once (an arrival the Inkorg shows) and passed.
        summary.givenUp += 1
        filedNow.push(message.id)
        // The arrival of a mail the hunt met first stays the hunt's, and would not leave it out of the next pass.
        if (newMail) failures[message.id] = GIVEN_UP
        continue
      }
      summary.notFiled += 1
      error ??= { code: filing.code, nextReadAt: null }
      if (filing.kind === 'failed' && filing.waitSec) waitFrom ??= { nextReadAt: now() + filing.waitSec * 1000 }
    }
    pageFiled = filedNow

    // Every message of the answer, fetched or not: Connect deletes the copies it made.
    await acknowledge(read, page.messages.map((message) => message.id))

    if (pause) {
      // As for a listing Connect cannot make for us: the reader's own pause, over the grant this run used.
      summary.paused += 1
      await fail(pause, now() + READER_PAUSE_MS, connection.encrypted_refresh_token)
      return null
    }
    if (error) {
      // The cursor stays: the next run reads this answer again and fetches
      // again, and what was handled now is left out.
      await fail(error.code, waitFrom?.nextReadAt ?? error.nextReadAt)
      return stopRun
    }
    if (waitFrom) {
      await wait(waitFrom.nextReadAt)
      return stopRun
    }
    if (newMail) {
      // One page, the newest. The mailbox was read now; its position stays the stream's.
      await saveNewMailRead(service, connection, { now: now(), failures })
      // The stream may move on in this run, and writes them back.
      mailbox.failures = failures
      break
    }
    // The stream has passed the answer: every mail of it, chosen or not and whoever filed it, moves the mark.
    for (const { receivedAt } of page.messages) newestFiledAt = later(newestFiledAt, come(receivedAt, now()))
    failures = Object.fromEntries(Object.entries(failures).filter(([id]) => !pageIds.has(id)))
    await saveReadPosition(service, connection, { cursor: page.nextCursor, now: now(), newestFiledAt, failures })
    pageFiled = []
    cursor = page.nextCursor
    since = null
    if (!page.more) {
      // The catch-up reached the newest mail: from here only what is new is read.
      if (catchUpFrom !== null) await completeBackfill(service, connection, now())
      break
    }
    if (onePage) break
  }
  return null
}

/**
 * One more CONNECTOR_RATE_LIMITED refusal: whether it is the key's limit,
 * KEY_LIMITED_AFTER of them in a row with no call answered between them.
 */
function keyLimited(read: MailboxRead): boolean {
  read.pace.limitedInARow += 1
  return read.pace.limitedInARow >= KEY_LIMITED_AFTER
}

/** Tell Connect the run is done with these messages. A failed acknowledgement only leaves copies that expire on their own. */
async function acknowledge(read: MailboxRead, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return
  try {
    await acknowledgeMailMessages(read.companyId, read.mailbox.connection.id, unique, read.deps.connect)
    read.summary.acknowledged += unique.length
  } catch (error) {
    read.log.warn('mail reader could not acknowledge; Connect deletes its copies within a day', {
      companyId: read.companyId,
      connectionId: read.mailbox.connection.id,
      code: error instanceof ConnectorCallError ? error.code : 'unknown',
    })
  }
}

/**
 * A chosen mail the reader gives up on, recorded once as an arrival of the
 * mailbox door: the Inkorg shows that it came and was not filed, and the
 * next read leaves it out (handledMessageIds). Neither holds for a mail the
 * receipt hunt met first, whose arrival stays the hunt's: it is passed
 * without a line in the Inkorg. Its envelope only; the mail itself stays in
 * the mailbox. False when the record could not be written, so the mail is
 * tried again rather than passed silently.
 */
async function recordNotFiled(read: MailboxRead, message: MailMessage, code: string, attempts: number): Promise<boolean> {
  const recorded = await recordArrival(read.service, {
    companyId: read.companyId,
    source: MAILBOX_READER_DOOR.arrivalSource,
    sourceRef: message.id,
    receivedAt: message.receivedAt,
    sender: { from: message.envelope.from, to: message.envelope.to, cc: message.envelope.cc },
    subject: message.envelope.subject,
    fetchedBy: MAILBOX_READER_DOOR.fetchedBy,
    sourceMeta: {
      provider: 'gmail',
      connection_id: read.mailbox.connection.id,
      not_filed: code,
      attempts,
      attachment_names: message.envelope.attachmentNames,
      original_missing: 'not_filed',
    },
  })
  if (recorded) read.log.warn('mail reader gave up a message', { companyId: read.companyId, connectionId: read.mailbox.connection.id, code, attempts })
  return recorded !== null
}

/** One chosen message: its copy downloaded, checked, read and filed through the mailbox door. */
async function fileMessage(read: MailboxRead, message: MailMessage, copy: MailCopy): Promise<Filing> {
  const { service, companyId, ownerId, log, now } = read
  const connectionId = read.mailbox.connection.id
  if (copy.size > MAX_MESSAGE_BYTES) return { kind: 'never', code: READER_CODES.tooLarge }
  // A link past its time is refused by storage; the next fetch brings a fresh one.
  if (Date.parse(copy.downloadExpiresAt) <= now()) return { kind: 'failed', code: READER_CODES.downloadFailed }

  const download = await downloadMessage(copy, read.connectOrigin, read.deps.fetch ?? globalThis.fetch)
  if (!download.ok) {
    log.warn('mail reader refused a download', { companyId, connectionId, code: download.code })
    return download.code === READER_CODES.downloadOrigin ? { kind: 'origin' } : { kind: 'failed', code: download.code }
  }

  let received: Awaited<ReturnType<ReceivedMailFromEml>>
  try {
    received = await read.readEml(download.bytes, `${message.id}.eml`)
  } catch {
    // The bytes are the ones Connect named, so this message will never read.
    return { kind: 'never', code: READER_CODES.unreadable }
  }

  try {
    const filed = await read.fileMail(service, {
      // The mailbox's own record of the message: Gmail's id and when Gmail received it.
      mail: { ...received.mail, provider: 'gmail', providerRef: message.id, receivedAt: message.receivedAt },
      dedupeKey: message.id,
      // The mailbox it came out of goes with each item: a company with several sees which one.
      door: { ...MAILBOX_READER_DOOR, mailbox: read.mailbox.connection.email_address },
      targets: [{ companyId, userId: ownerId, inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false }],
      // The cursor is not moved past a mail handed back, so it is read again.
      mayHandBack: () => true,
    })
    if (filed.handedBack) return { kind: 'quota', retryAfterSec: filed.retryAfterSec }
    // Over the company's day quota the mail is recorded as dropped and filed
    // nothing: it waits here instead, and is read again when the quota says.
    const [filing] = filed.filings
    if (filing?.reason === 'rate_limited') {
      return { kind: 'quota', retryAfterSec: filing.retryAfterSec ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS }
    }
    return { kind: 'filed' }
  } catch (error) {
    log.error('mail reader could not file a message', error instanceof Error ? error : new Error(String(error)), {
      companyId,
      connectionId,
    })
    // Storage or the database away (isOutage) is no fault of the mail's. Each try takes a unit of the Inkorg quota, and a
    // push reads the mailbox the moment new mail comes, so without the wait an outage could spend the day's.
    return { kind: 'failed', code: READER_CODES.filingFailed, ...(isOutage(error) ? { waitSec: DEFAULT_RATE_LIMIT_WAIT_SECONDS } : {}) }
  }
}
