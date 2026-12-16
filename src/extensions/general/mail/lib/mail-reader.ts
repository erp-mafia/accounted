/**
 * The mail reader: received mail from a connected Gmail mailbox, read on a
 * schedule through Accounted Connect's mail family and filed into the
 * Inkorg through the mailbox door.
 *
 * Dark by default. It reads nothing unless the company is switched on
 * (company feature `mail_reader`: MAIL_READER_COMPANY_IDS or an enabled
 * company_features row), and Connect answers nothing while its own switch
 * (MAIL_FAMILY_ENABLED) is off. With no company switched on the cron reads no
 * table beyond the switch and calls nothing.
 *
 * One run, per mailbox of a switched-on company, oldest read first:
 *
 *   1. Claim the mailbox (mail-reader-state.ts, a lease), so two runs never
 *      read it at once. A mailbox whose Retry-After has not passed waits.
 *   2. A Google access token from the stored grant (connections.ts,
 *      getAccessToken: the hunt's refresh code), sent to Connect for this
 *      call only.
 *   3. `messages` from the stored cursor, or from a day on the first read:
 *      envelopes, and per message a short-lived link to Connect's copy.
 *   4. Choose from the envelope alone (envelope-triage.ts,
 *      isBusinessDocumentMail). Only a chosen mail is downloaded; its size
 *      and sha256 are checked against what Connect said before it is read.
 *   5. File each chosen mail through the Inkorg's fileReceivedMail as the
 *      mailbox door (dedupe on the provider's message id, door safety and
 *      the forwarded-part caps are that function's).
 *   6. Acknowledge every message of the answer, chosen or not, so Connect
 *      deletes its copies.
 *   7. Store nextCursor only when every chosen mail was filed. Otherwise the
 *      next run reads the same answer again (fresh links) and the Inkorg's
 *      dedupe files nothing twice.
 *
 * Bounds: at most MAX_LISTED_PER_MAILBOX messages per mailbox per run, small
 * pages, and no step started that could run past the run's deadline.
 */
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { MailMessage, MailMessagesRequest, MailMessagesResponse } from '@accounted/connect-contract'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { ConnectorCallError } from '@/lib/connect/instance/connector-fetch'
import {
  FILE_RECEIVED_MAIL_SERVICE,
  RECEIVED_MAIL_FROM_EML_SERVICE,
  receivedMailKeyProblem,
  type ReceivedMailDoor,
  type ReceivedMailFromEml,
  type ReceivedMailServices,
} from '@/lib/intake/received-mail'
import type { Logger } from '@/lib/logger'
import { getAccessToken, markNeedsReconsent, type MailConnectionRow } from './connections'
import {
  MAIL_CONNECT_UNCONFIGURED,
  MAIL_TIMEOUT_MS,
  acknowledgeMailMessages,
  listMailMessages,
  type MailConnectDeps,
} from './connect-mail'
import { isBusinessDocumentMail } from './envelope-triage'
import {
  claimMailbox,
  companyOwnerId,
  forgetReadPosition,
  listReadableMailboxes,
  recordReadFailure,
  releaseMailbox,
  saveReadPosition,
  type ReadableMailbox,
} from './mail-reader-state'
import { canonicalOrigin } from './search-service'

/** The mailbox door, on every row a read mail becomes (lib/intake/received-mail.ts). */
export const MAILBOX_READER_DOOR: ReceivedMailDoor = {
  arrivalSource: 'mailbox',
  fetchedBy: { type: 'cron', label: 'mailbox-reader' },
  historyActor: { type: 'system', id: 'mailbox-reader' },
}

/** Messages one `messages` call asks for: a page Connect copies quickly. */
export const PAGE_LIMIT = 25
/** Messages listed per mailbox per run, chosen or not; the rest wait for the next run. */
export const MAX_LISTED_PER_MAILBOX = 100
/** `messages` calls per mailbox per run: the pages, a token refresh's retry and a cursor restart. Bounds a run of empty pages too. */
const MAX_CALLS_PER_MAILBOX = Math.ceil(MAX_LISTED_PER_MAILBOX / PAGE_LIMIT) + 2
/** The first read starts this many days back. */
export const FIRST_READ_LOOKBACK_DAYS = 30
/** After Connect refused the cursor, the read starts again this many days before the last good read. */
export const CURSOR_RESTART_MARGIN_DAYS = 2
/** The wait after a rate limit that named no Retry-After: one cron interval. */
export const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 15 * 60
/** The largest message downloaded: Gmail's own limit for a received mail. */
export const MAX_MESSAGE_BYTES = 50 * 1024 * 1024
/** One download of a message from Connect's copy. */
export const DOWNLOAD_TIMEOUT_MS = 30_000
/** Time left that starting one filing needs: its download, and the Inkorg's reading up to the run's model deadline. */
const FILING_ROOM_MS = DOWNLOAD_TIMEOUT_MS + 30_000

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

/** The reader's own codes in reader_last_error_code, beside Connect's. */
export const READER_CODES = {
  tokenUnavailable: 'MAIL_READER_TOKEN_UNAVAILABLE',
  downloadFailed: 'MAIL_READER_DOWNLOAD_FAILED',
  downloadIntegrity: 'MAIL_READER_DOWNLOAD_INTEGRITY',
  filingFailed: 'MAIL_READER_FILING_FAILED',
  inkorgQuota: 'MAIL_READER_INKORG_QUOTA',
  outOfTime: 'MAIL_READER_OUT_OF_TIME',
} as const

/** The last_error_code a mailbox is parked under when Connect says the account has no mailbox it can read. */
export const MAILBOX_NOT_FOUND_CODE = 'mailbox_not_found'

export interface MailReaderSummary {
  /** Why nothing was read at all; absent when the run read. */
  skipped?: 'no_company' | 'no_inkorg'
  companies: number
  mailboxes: number
  /** Mailboxes another run held. */
  held: number
  /** Mailboxes still inside a Retry-After. */
  waiting: number
  listed: number
  chosen: number
  filed: number
  /** Chosen mails not filed this run (download, integrity, filing or quota); read again next run. */
  notFiled: number
  /** Chosen mails that can never be filed (an id the Inkorg cannot key, too large, unreadable). */
  unfileable: number
  acknowledged: number
  /** Mailboxes parked for a person to connect again. */
  parked: number
  /** Mailboxes whose read failed on our side (a database write); the next run tries again. */
  errors: number
  /** Connect's code when the family was off for this installation; the run stopped there. */
  familyOff: string | null
}

export interface MailReaderDeps {
  now?: () => number
  connect?: MailConnectDeps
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
  /** The companies the mail_reader switch names, in order. */
  companyIds: readonly string[]
  /** The Inkorg's services (the invoice-inbox extension's registry entry); null when the extension is off. */
  services: Partial<ReceivedMailServices> | null
  /** Epoch ms no step may still be running past. */
  deadlineAt: number
  log: Logger
}

type Filing = 'filed' | 'unfileable' | { failed: string } | { handedBack: number }

function emptySummary(): MailReaderSummary {
  return {
    companies: 0,
    mailboxes: 0,
    held: 0,
    waiting: 0,
    listed: 0,
    chosen: 0,
    filed: 0,
    notFiled: 0,
    unfileable: 0,
    acknowledged: 0,
    parked: 0,
    errors: 0,
    familyOff: null,
  }
}

/**
 * The first day a read asks for when it has no cursor: a few days before the
 * last good read when there was one (Connect refused the cursor, or a restart
 * never finished), else FIRST_READ_LOOKBACK_DAYS back. A mail read twice is
 * filed once (the Inkorg dedupes on the message id).
 */
export function readSince(lastReadAt: string | null, now: number): string {
  if (lastReadAt) return addDaysIso(todayIsoStockholm(new Date(lastReadAt)), -CURSOR_RESTART_MARGIN_DAYS)
  return addDaysIso(todayIsoStockholm(new Date(now)), -FIRST_READ_LOOKBACK_DAYS)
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
 * The message's .eml from Connect's copy, refused unless it is exactly the
 * `size` bytes whose sha256 Connect named. The link carries its own
 * signature and goes nowhere else: no redirect is followed and nothing of
 * ours is sent with it.
 */
export async function downloadMessage(
  message: Pick<MailMessage, 'downloadUrl' | 'size' | 'sha256'>,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; bytes: ArrayBuffer } | { ok: false; code: string }> {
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

/** Run the reader over the switched-on companies' mailboxes. */
export async function runMailReader(run: MailReaderRun, deps: MailReaderDeps = {}): Promise<MailReaderSummary> {
  const summary = emptySummary()
  const now = deps.now ?? Date.now
  const { service, log } = run
  if (run.companyIds.length === 0) return { ...summary, skipped: 'no_company' }

  // Without the Inkorg there is nothing to file into, so nothing is read.
  const fileMail = run.services?.[FILE_RECEIVED_MAIL_SERVICE]
  const readEml = run.services?.[RECEIVED_MAIL_FROM_EML_SERVICE]
  if (!fileMail || !readEml) return { ...summary, skipped: 'no_inkorg' }

  const accessToken =
    deps.accessToken ??
    ((client: SupabaseClient, connection: MailConnectionRow, options: { refresh?: boolean }) =>
      getAccessToken(client, connection, canonicalOrigin(), options))

  // Every mailbox of every switched-on company, the one read longest ago first,
  // so a slow mailbox cannot keep the others from ever being read.
  const queue: Array<{ companyId: string; ownerId: string; mailbox: ReadableMailbox }> = []
  for (const companyId of run.companyIds) {
    try {
      const ownerId = await companyOwnerId(service, companyId)
      if (!ownerId) {
        log.warn('mail reader skipped a company without an owner', { companyId })
        continue
      }
      summary.companies += 1
      for (const mailbox of await listReadableMailboxes(service, companyId)) queue.push({ companyId, ownerId, mailbox })
    } catch (error) {
      summary.errors += 1
      log.error('mail reader could not list a company\'s mailboxes', error instanceof Error ? error : new Error(String(error)), { companyId })
    }
  }
  queue.sort((a, b) => (a.mailbox.lastReadAt ?? '').localeCompare(b.mailbox.lastReadAt ?? ''))
  summary.mailboxes = queue.length

  const timeLeft = (): number => run.deadlineAt - now()

  for (const { companyId, ownerId, mailbox } of queue) {
    // A page call is the longest step; none is started that could outlive the run.
    if (timeLeft() < MAIL_TIMEOUT_MS.messages) break
    if (mailbox.nextReadAt && Date.parse(mailbox.nextReadAt) > now()) {
      summary.waiting += 1
      continue
    }
    const { connection } = mailbox
    const lease = await claimMailbox(service, connection, now())
    if (!lease) {
      summary.held += 1
      continue
    }
    let stop: 'family_off' | 'key_rate_limited' | null = null
    try {
      stop = await readMailbox({ ...run, companyId, ownerId, mailbox, summary, timeLeft, now, accessToken, fileMail, readEml, deps })
    } catch (error) {
      // One mailbox's failure never costs the others their read.
      summary.errors += 1
      log.error('mail reader failed on a mailbox', error instanceof Error ? error : new Error(String(error)), {
        companyId,
        connectionId: connection.id,
      })
    } finally {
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
    if (stop === 'family_off') {
      // Once per run: the family is off for the whole installation.
      log.info('mail reader stopped: the mail family is not open to this installation', { code: summary.familyOff })
      break
    }
    if (stop === 'key_rate_limited') {
      log.warn('mail reader stopped: Connect rate-limited the connector key')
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
  deps: MailReaderDeps
}

/** One mailbox, while this run holds it. Answers why the whole run must stop, or null. */
async function readMailbox(read: MailboxRead): Promise<'family_off' | 'key_rate_limited' | null> {
  const { service, companyId, mailbox, summary, log, now } = read
  const { connection } = mailbox
  const fail = (code: string, nextReadAt?: number | null) =>
    recordReadFailure(service, connection, { code, now: now(), nextReadAt })

  let token = await read.accessToken(service, connection, {})
  if (!token) {
    // A dead grant is already parked as needing a reconnect (getAccessToken);
    // a token endpoint that failed is tried again next run.
    await fail(READER_CODES.tokenUnavailable)
    return null
  }

  let cursor = mailbox.cursor
  let since: string | null = cursor ? null : readSince(mailbox.lastReadAt, now())
  let refreshed = false
  let restarted = false
  let listed = 0
  let calls = 0
  const seen = new Set<string>()

  while (listed < MAX_LISTED_PER_MAILBOX && calls < MAX_CALLS_PER_MAILBOX && read.timeLeft() >= MAIL_TIMEOUT_MS.messages) {
    calls += 1
    const limit = Math.min(PAGE_LIMIT, MAX_LISTED_PER_MAILBOX - listed)
    const request: MailMessagesRequest = cursor
      ? { mailbox: connection.id, provider: 'gmail', cursor, limit }
      : { mailbox: connection.id, provider: 'gmail', since, limit }

    let page: MailMessagesResponse
    try {
      page = await listMailMessages(companyId, token, request, read.deps.connect)
    } catch (error) {
      if (!(error instanceof ConnectorCallError)) throw error
      const code = error.code
      if (FAMILY_OFF_CODES.has(code)) {
        summary.familyOff = code
        return 'family_off'
      }
      if (code === 'CONNECTOR_MAIL_RECONNECT_REQUIRED') {
        // The contract's order: refresh once and ask again. A grant Google
        // refuses to refresh is parked by getAccessToken itself; a fresh
        // token refused again needs a person to connect the mailbox again.
        if (!refreshed) {
          refreshed = true
          const fresh = await read.accessToken(service, connection, { refresh: true })
          if (!fresh) {
            await fail(READER_CODES.tokenUnavailable)
            return null
          }
          token = fresh
          continue
        }
        await markNeedsReconsent(service, connection, 'invalid_grant')
        summary.parked += 1
        await fail(code)
        return null
      }
      if (code === 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND') {
        await markNeedsReconsent(service, connection, MAILBOX_NOT_FOUND_CODE)
        summary.parked += 1
        await fail(code)
        return null
      }
      if (code === 'CONNECTOR_MAIL_CURSOR_INVALID' && cursor && !restarted) {
        restarted = true
        await forgetReadPosition(service, connection)
        cursor = null
        since = readSince(mailbox.lastReadAt, now())
        continue
      }
      if (code === 'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED') {
        const wait = error.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS
        await fail(code, now() + wait * 1000)
        return null
      }
      if (code === 'CONNECTOR_RATE_LIMITED') {
        const wait = error.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS
        await fail(code, now() + wait * 1000)
        return 'key_rate_limited'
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

    let firstFailure: { code: string; nextReadAt: number | null } | null = null
    for (const message of chosen) {
      if (read.timeLeft() < FILING_ROOM_MS) {
        firstFailure ??= { code: READER_CODES.outOfTime, nextReadAt: null }
        summary.notFiled += 1
        continue
      }
      const filing = await fileMessage(read, message)
      if (filing === 'filed') summary.filed += 1
      else if (filing === 'unfileable') summary.unfileable += 1
      else {
        summary.notFiled += 1
        if ('handedBack' in filing) {
          // The Inkorg's quota: the rest of the answer waits with it.
          firstFailure ??= { code: READER_CODES.inkorgQuota, nextReadAt: now() + filing.handedBack * 1000 }
          break
        }
        firstFailure ??= { code: filing.failed, nextReadAt: null }
      }
    }

    // Every message of the answer, chosen or not: Connect deletes its copies.
    await acknowledge(read, page.messages.map((message) => message.id))

    if (firstFailure) {
      // The cursor stays: the next run reads this answer again with fresh
      // links, and what was filed now is not filed twice.
      await fail(firstFailure.code, firstFailure.nextReadAt)
      return null
    }
    await saveReadPosition(service, connection, page.nextCursor, now())
    cursor = page.nextCursor
    since = null
    if (!page.more) break
  }
  return null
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

/** One chosen message: downloaded, checked, read and filed through the mailbox door. */
async function fileMessage(read: MailboxRead, message: MailMessage): Promise<Filing> {
  const { service, companyId, ownerId, log, now } = read
  const connectionId = read.mailbox.connection.id
  // The Inkorg keys the mail by the provider's id as it is; one it cannot
  // keep as it is can never be filed, and must not hold the cursor.
  if (receivedMailKeyProblem(MAILBOX_READER_DOOR.arrivalSource, message.id) || message.size > MAX_MESSAGE_BYTES) {
    log.warn('mail reader left a message it cannot file', { companyId, connectionId, messageId: message.id.slice(0, 64), size: message.size })
    return 'unfileable'
  }
  // A link past its time is refused by Connect; the next read brings a fresh one.
  if (Date.parse(message.downloadExpiresAt) <= now()) return { failed: READER_CODES.downloadFailed }

  const download = await downloadMessage(message, read.deps.fetch ?? globalThis.fetch)
  if (!download.ok) {
    log.warn('mail reader refused a download', { companyId, connectionId, code: download.code })
    return { failed: download.code }
  }

  let received: Awaited<ReturnType<ReceivedMailFromEml>>
  try {
    received = await read.readEml(download.bytes, `${message.id}.eml`)
  } catch {
    // The bytes are the ones Connect named, so this message will never read.
    log.warn('mail reader could not read a message as mail', { companyId, connectionId })
    return 'unfileable'
  }

  try {
    const filed = await read.fileMail(service, {
      // The mailbox's own record of the message: Gmail's id and when Gmail received it.
      mail: { ...received.mail, provider: 'gmail', providerRef: message.id, receivedAt: message.receivedAt },
      dedupeKey: message.id,
      door: MAILBOX_READER_DOOR,
      targets: [{ companyId, userId: ownerId, inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false }],
      // The cursor is not moved past a mail handed back, so it is read again.
      mayHandBack: () => true,
    })
    if (filed.handedBack) return { handedBack: filed.retryAfterSec }
    // Over the company's day quota the mail is recorded as dropped and filed
    // nothing: it waits here instead, and is read again when the quota says.
    const [filing] = filed.filings
    if (filing?.reason === 'rate_limited') return { handedBack: filing.retryAfterSec ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS }
    return 'filed'
  } catch (error) {
    log.error('mail reader could not file a message', error instanceof Error ? error : new Error(String(error)), {
      companyId,
      connectionId,
    })
    return { failed: READER_CODES.filingFailed }
  }
}
