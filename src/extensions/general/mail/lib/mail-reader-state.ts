/**
 * What the mail reader keeps per connected mailbox (mail_connections, the
 * reader_* columns of migration 20261216204400): the consent to read it on a
 * schedule, its place in the mailbox, its last attempt, read and failure, the
 * mails that keep failing, when it may read again, and the lease that keeps
 * two runs off one mailbox.
 *
 * Service role only, like every reader of mail_connections (connections.ts):
 * there is no RLS on this path, so every statement names the company.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { liveMemberships, membershipKey } from '@/lib/company/company-access'
import { MAILBOX_READER_ACTOR, receivedMailHistoryId, receivedMailKey } from '@/lib/intake/received-mail'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { chunk } from '@/lib/utils'
import {
  SCOPE_MISSING,
  findConnectionOwner,
  grantLacksMailScope,
  listActiveConnections,
  markNeedsReconsent,
  type MailConnectionRow,
} from './connections'

const log = createLogger('mail-reader-state')

/** A mailbox the reader may read: a usable Gmail grant whose owner consented, and where the reader is in it. */
export interface ReadableMailbox {
  connection: MailConnectionRow
  /** Connect's nextCursor of the last answer handled in full; null before the first read. */
  cursor: string | null
  lastReadAt: string | null
  lastAttemptAt: string | null
  /** No read before this instant; null when free to read. */
  nextReadAt: string | null
  /** Attempts so far of chosen mails that failed to file, by message id, until the stream has stored the answer they are in. */
  failures: Record<string, number>
  /**
   * When the provider received the newest mail the stream has passed, filed
   * by it or not, as of the stored position: where the reader starts again
   * when Connect refuses the cursor. Written with the position alone
   * (saveReadPosition): a listing comes newest first, so a held page, or the
   * new mail pass beside the stream, would move it past mail nobody has read.
   */
  newestFiledAt: string | null
  /** The mails of the held answer the reader already filed: not filed again when it is read again. */
  pageFiled: string[]
  /**
   * The first day the reader's catch-up reads from (the start of the oldest
   * open fiscal year when it began); null before it began.
   */
  backfillFrom: string | null
  /** When the catch-up reached the newest mail; null while it runs or before it began. */
  backfillCompletedAt: string | null
  /** When Gmail stops announcing new mail here (mail-push.ts); read only when asked for (listReadableMailboxes withWatch). */
  watchExpiresAt?: string | null
  /** When a verified announcement last named the mailbox; read only withWatch. */
  lastPushAt?: string | null
  /** An announcement no read has covered yet; read only withWatch. */
  pushPendingAt?: string | null
}

/**
 * The companies a reader run covers: the ids the mail_reader switch names, or
 * every company (`*`, registry.ts). Every company is never a list of ids: the
 * run reads the consented mailboxes themselves (listAllReadableMailboxes).
 */
export type ReaderCompanies = readonly string[] | 'all'

/** The stored failures, as counts by message id; anything else reads as none. */
function failuresOf(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, number> = {}
  for (const [id, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count === 'number' && Number.isInteger(count) && count > 0) out[id] = count
  }
  return out
}

/** The reader's columns of a mailbox beside its id, and who connected it (whose consent it is). */
const READER_STATE_COLUMNS =
  'connected_by, reader_consented_at, reader_cursor, reader_last_read_at, reader_last_attempt_at, reader_next_read_at, reader_failures, reader_newest_filed_at, reader_page_filed, backfill_from, backfill_completed_at'
/** The push columns (migration 20261217153000), read only while push is on. */
const READER_WATCH_COLUMNS = 'reader_watch_expires_at, reader_last_push_at, reader_push_pending_at'

/** A mailbox's reader columns as read; the column list is chosen at run time, so its rows are named here. */
interface ReaderStateRow {
  id: string
  /** Who connected the mailbox: the person whose consent reader_consented_at is. */
  connected_by: string | null
  reader_consented_at: string | null
  reader_cursor: string | null
  reader_last_read_at: string | null
  reader_last_attempt_at: string | null
  reader_next_read_at: string | null
  reader_failures: unknown
  reader_newest_filed_at: string | null
  reader_page_filed: string[] | null
  backfill_from?: string | null
  backfill_completed_at?: string | null
  reader_watch_expires_at?: string | null
  reader_last_push_at?: string | null
  reader_push_pending_at?: string | null
}

/** One mailbox the reader may read, from its grant and its reader columns; null without its owner's consent. */
function readableOf(connection: MailConnectionRow, state: ReaderStateRow | undefined, withWatch: boolean): ReadableMailbox | null {
  if (!state?.reader_consented_at) return null
  return {
    connection,
    cursor: state.reader_cursor,
    lastReadAt: state.reader_last_read_at,
    lastAttemptAt: state.reader_last_attempt_at,
    nextReadAt: state.reader_next_read_at,
    failures: failuresOf(state.reader_failures),
    newestFiledAt: state.reader_newest_filed_at,
    pageFiled: Array.isArray(state.reader_page_filed) ? state.reader_page_filed : [],
    backfillFrom: state.backfill_from ?? null,
    backfillCompletedAt: state.backfill_completed_at ?? null,
    ...(withWatch
      ? {
          watchExpiresAt: state.reader_watch_expires_at ?? null,
          lastPushAt: state.reader_last_push_at ?? null,
          pushPendingAt: state.reader_push_pending_at ?? null,
        }
      : {}),
  }
}

/**
 * The company's mailboxes the reader may read: the connections a search may
 * use (listActiveConnections: active, and a grant without the Gmail scope
 * parked as needing a reconnect), Gmail only, and only those whose
 * reader_consented_at is set. The company switch alone never reads a
 * colleague's mailbox: the person who connected it agreed, by connecting it
 * (extensions/general/mail/index.ts, the OAuth callback, for a mailbox new
 * to the company) or with the switch on Vägar in (PUT /connections/reader),
 * and is still a member of the live company (consentStillStands).
 *
 * `withWatch` reads the mailbox's push state too (reader_watch_expires_at,
 * reader_last_push_at, reader_push_pending_at; migration 20261217153000):
 * only asked for while push is on (push-switch.ts, gmailPushEnabled), so
 * with it off the reader reads exactly the columns it read before.
 */
export async function listReadableMailboxes(
  service: SupabaseClient,
  companyId: string,
  options: { withWatch?: boolean } = {},
): Promise<ReadableMailbox[]> {
  const connections = (await listActiveConnections(service, companyId)).filter((c) => c.provider === 'gmail')
  if (connections.length === 0) return []
  const withWatch = options.withWatch === true
  const { data, error } = await service
    .from('mail_connections')
    .select(withWatch ? `id, ${READER_STATE_COLUMNS}, ${READER_WATCH_COLUMNS}` : `id, ${READER_STATE_COLUMNS}`)
    .eq('company_id', companyId)
    .in(
      'id',
      connections.map((c) => c.id),
    )
    .not('reader_consented_at', 'is', null)
  if (error) throw new Error(`mail reader state read failed: ${error.message}`)
  const states = new Map(((data ?? []) as unknown as ReaderStateRow[]).map((row) => [row.id, row]))
  const consented = connections.flatMap((connection) => {
    const state = states.get(connection.id)
    const mailbox = readableOf(connection, state, withWatch)
    return mailbox && state ? [{ mailbox, connectedBy: state.connected_by }] : []
  })
  return (await consentStillStands(service, consented, (c) => ({ companyId, connectedBy: c.connectedBy }))).map((c) => c.mailbox)
}

/**
 * The ones whose consent still stands: the person who connected the mailbox
 * (connected_by, whose consent reader_consented_at is) is still a member of
 * the mailbox's company, and the company is live (liveMemberships). Someone
 * removed from a company can no longer turn the reading off there, so their
 * mailbox is not read, announced or watched; its owners and admins can still
 * disconnect it. Every read of the reader's mailboxes goes through here, in
 * one batched read.
 */
async function consentStillStands<T>(
  service: SupabaseClient,
  items: readonly T[],
  ownerOf: (item: T) => { companyId: string; connectedBy: string | null },
): Promise<T[]> {
  const pairs = items.flatMap((item) => {
    const { companyId, connectedBy } = ownerOf(item)
    return connectedBy ? [{ companyId, userId: connectedBy }] : []
  })
  if (pairs.length === 0) return []
  const live = await liveMemberships(service, pairs)
  return items.filter((item) => {
    const { companyId, connectedBy } = ownerOf(item)
    return connectedBy !== null && live.has(membershipKey(companyId, connectedBy))
  })
}

/** The grant's columns a read needs (MailConnectionRow), and what tells a grant without the Gmail scope. */
const GRANT_COLUMNS =
  'id, company_id, provider, email_address, encrypted_refresh_token, encrypted_access_token, access_token_expires_at, scope_label, status, scopes, updated_at'

/**
 * What listAllReadableMailboxes reads: the grant and all of the reader's
 * columns. The push columns are read whether push is on or not, their
 * migration (20261217153000) having come before this read; they reach the
 * answer only `withWatch`.
 */
const ALL_READABLE_COLUMNS = `${GRANT_COLUMNS}, ${READER_STATE_COLUMNS}, ${READER_WATCH_COLUMNS}`

/**
 * listReadableMailboxes for every company at once, for a run the switch
 * opens to every company (`*`): the consented, active Gmail grants of the
 * whole installation in one paged read, never a read per company. A grant
 * without the Gmail scope is parked as needing a reconnect and left out, as
 * listActiveConnections parks it for one company, and so is a mailbox whose
 * consent no longer stands (consentStillStands).
 */
export async function listAllReadableMailboxes(
  service: SupabaseClient,
  options: { withWatch?: boolean } = {},
): Promise<ReadableMailbox[]> {
  const withWatch = options.withWatch === true
  type Row = MailConnectionRow & ReaderStateRow & { scopes: string[] | null; updated_at: string }
  const rows = await fetchAllRows<Row>(
    ({ from, to }) =>
      service
        .from('mail_connections')
        .select(ALL_READABLE_COLUMNS)
        .eq('provider', 'gmail')
        .eq('status', 'active')
        .not('reader_consented_at', 'is', null)
        .order('id', { ascending: true })
        .range(from, to) as unknown as PromiseLike<{ data: Row[] | null; error: { message: string } | null }>,
  )
  const consented: Array<{ mailbox: ReadableMailbox; connectedBy: string | null }> = []
  for (const row of rows) {
    if (grantLacksMailScope(row)) {
      await markNeedsReconsent(service, row, SCOPE_MISSING, { updatedAt: row.updated_at })
      log.info('parked a mailbox whose grant cannot read Gmail', { connectionId: row.id, companyId: row.company_id })
      continue
    }
    const connection: MailConnectionRow = {
      id: row.id,
      company_id: row.company_id,
      provider: row.provider,
      email_address: row.email_address,
      encrypted_refresh_token: row.encrypted_refresh_token,
      encrypted_access_token: row.encrypted_access_token,
      access_token_expires_at: row.access_token_expires_at,
      scope_label: row.scope_label,
      status: row.status,
    }
    const mailbox = readableOf(connection, row, withWatch)
    if (mailbox) consented.push({ mailbox, connectedBy: row.connected_by })
  }
  const standing = await consentStillStands(service, consented, (c) => ({
    companyId: c.mailbox.connection.company_id,
    connectedBy: c.connectedBy,
  }))
  return standing.map((c) => c.mailbox)
}

/**
 * The consented Gmail mailboxes of `address` in these companies (every
 * company when the switch is `*`): the ones a push announcement for that
 * account is about. The address is kept lower case (connections.ts,
 * saveConnection), so equality is case-insensitive. Only a mailbox whose
 * consent still stands (consentStillStands). Whether each may be read now
 * (its grant, its wait) is the reader's to decide; this only narrows a push
 * to its mailboxes.
 */
export async function pushTargets(
  service: SupabaseClient,
  address: string,
  companies: ReaderCompanies,
): Promise<Array<{ id: string; companyId: string }>> {
  if (companies !== 'all' && companies.length === 0) return []
  const query = service.from('mail_connections').select('id, company_id, connected_by')
  const { data, error } = await (companies === 'all' ? query : query.in('company_id', [...companies]))
    .eq('provider', 'gmail')
    .eq('status', 'active')
    .eq('email_address', address.trim().toLowerCase())
    .not('reader_consented_at', 'is', null)
  if (error) throw new Error(`mail push target read failed: ${error.message}`)
  const rows = (data ?? []) as Array<{ id: string; company_id: string; connected_by: string | null }>
  const standing = await consentStillStands(service, rows, (row) => ({ companyId: row.company_id, connectedBy: row.connected_by }))
  return standing.map((row) => ({ id: row.id, companyId: row.company_id }))
}

/** A push mark no read has claimed for this long is taken as abandoned: the next announcement takes it over. */
export const PUSH_MARK_STALE_MS = 2 * 60 * 1000

/**
 * A verified announcement named these mailboxes: record that announcements
 * arrive (reader_last_push_at, every one), and mark each that no read has
 * yet to cover (reader_push_pending_at). Answers the mailboxes this
 * announcement marked: their read is its to start. A mailbox already marked
 * by an earlier announcement is that one's (coalesced), unless its mark is
 * older than PUSH_MARK_STALE_MS.
 */
export async function markPushed(
  service: SupabaseClient,
  targets: ReadonlyArray<{ id: string; companyId: string }>,
  now: number,
): Promise<Set<string>> {
  if (targets.length === 0) return new Set()
  const ids = targets.map((t) => t.id)
  const companies = [...new Set(targets.map((t) => t.companyId))]
  const at = new Date(now).toISOString()
  const seen = await service.from('mail_connections').update({ reader_last_push_at: at }).in('id', ids).in('company_id', companies)
  if (seen.error) throw new Error(`mail push record failed: ${seen.error.message}`)
  // Each a conditional UPDATE, so of announcements arriving together exactly one marks a mailbox.
  const fresh = await service
    .from('mail_connections')
    .update({ reader_push_pending_at: at })
    .in('id', ids)
    .in('company_id', companies)
    .is('reader_push_pending_at', null)
    .select('id')
  if (fresh.error) throw new Error(`mail push mark failed: ${fresh.error.message}`)
  const stale = await service
    .from('mail_connections')
    .update({ reader_push_pending_at: at })
    .in('id', ids)
    .in('company_id', companies)
    .lt('reader_push_pending_at', new Date(now - PUSH_MARK_STALE_MS).toISOString())
    .select('id')
  if (stale.error) throw new Error(`mail push mark failed: ${stale.error.message}`)
  return new Set([...((fresh.data ?? []) as Array<{ id: string }>), ...((stale.data ?? []) as Array<{ id: string }>)].map((row) => row.id))
}

/** What a push read needs to know of its mailboxes: the mark, the last claim, the lease and any wait. */
export interface PushState {
  pendingAt: string | null
  lastAttemptAt: string | null
  leaseUntil: string | null
  nextReadAt: string | null
}

export async function pushStates(
  service: SupabaseClient,
  targets: ReadonlyArray<{ id: string; companyId: string }>,
): Promise<Map<string, PushState>> {
  if (targets.length === 0) return new Map()
  const { data, error } = await service
    .from('mail_connections')
    .select('id, reader_push_pending_at, reader_last_attempt_at, reader_lease_until, reader_next_read_at')
    .in(
      'id',
      targets.map((t) => t.id),
    )
    .in('company_id', [...new Set(targets.map((t) => t.companyId))])
  if (error) throw new Error(`mail push state read failed: ${error.message}`)
  return new Map(
    ((data ?? []) as Array<{
      id: string
      reader_push_pending_at: string | null
      reader_last_attempt_at: string | null
      reader_lease_until: string | null
      reader_next_read_at: string | null
    }>).map((row) => [
      row.id,
      {
        pendingAt: row.reader_push_pending_at,
        lastAttemptAt: row.reader_last_attempt_at,
        leaseUntil: row.reader_lease_until,
        nextReadAt: row.reader_next_read_at,
      },
    ]),
  )
}

/** One mailbox's grant, whether its owner consented to scheduled reading, and the end of its watch; null when the company has no such mailbox. */
export async function readerWatchOf(
  service: SupabaseClient,
  companyId: string,
  connectionId: string,
): Promise<{ connection: MailConnectionRow; consented: boolean; watchExpiresAt: string | null } | null> {
  const { data, error } = await service
    .from('mail_connections')
    .select(
      'id, company_id, provider, email_address, encrypted_refresh_token, encrypted_access_token, access_token_expires_at, scope_label, status, reader_consented_at, reader_watch_expires_at',
    )
    .eq('id', connectionId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(`mail reader watch read failed: ${error.message}`)
  if (!data) return null
  const row = data as MailConnectionRow & { reader_consented_at: string | null; reader_watch_expires_at: string | null }
  const { reader_consented_at: consentedAt, reader_watch_expires_at: watchExpiresAt, ...connection } = row
  return { connection, consented: consentedAt !== null, watchExpiresAt }
}

/** The end of the watch Connect made, written only while the owner's consent stands, so a consent taken back meanwhile is not watched. */
export async function saveReaderWatch(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  expiresAt: string,
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({ reader_watch_expires_at: expiresAt })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
    .not('reader_consented_at', 'is', null)
  if (error) throw new Error(`mail reader watch save failed: ${error.message}`)
}

/** The reader holds no watch for the mailbox any more. */
export async function clearReaderWatch(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({ reader_watch_expires_at: null })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
  if (error) throw new Error(`mail reader watch clear failed: ${error.message}`)
}

/**
 * Whether another consented mailbox of the same Gmail account, in any
 * company, still holds a live watch. Gmail keeps one watch per account, so
 * stopping this one would end that mailbox's announcements too.
 */
export async function liveWatchElsewhere(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'email_address'>,
  now: number,
): Promise<boolean> {
  const { data, error } = await service
    .from('mail_connections')
    .select('id')
    .eq('provider', 'gmail')
    .eq('status', 'active')
    .eq('email_address', connection.email_address.trim().toLowerCase())
    .neq('id', connection.id)
    .not('reader_consented_at', 'is', null)
    .gt('reader_watch_expires_at', new Date(now).toISOString())
    .limit(1)
  if (error) throw new Error(`mail reader shared watch read failed: ${error.message}`)
  return ((data ?? []) as unknown[]).length > 0
}

/**
 * How long a run holds a mailbox: the cron route's maxDuration (300 s) and a
 * minute more, so a run always ends before its lease does and a run that
 * dies keeps the mailbox no longer than this.
 */
export const READER_LEASE_MS = 6 * 60 * 1000

/** reader_lease_until of a mailbox no run holds. */
const LEASE_FREE = '1970-01-01T00:00:00.000Z'

/**
 * Claim the mailbox for this run: one conditional UPDATE, so of runs that
 * start together exactly one wins (the pattern of
 * digital_mailbox_connections.receive_sync_lease_until). The claim is the
 * attempt the next runs order by. Answers the lease this run holds, or null
 * while another run holds the mailbox.
 */
export async function claimMailbox(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  now: number,
  options: {
    /**
     * While push is on: the claim also clears the mailbox's push mark. Every
     * mark there at the claim was set before it, so the read that follows
     * covers it; a mark set after the claim stays for the next read.
     */
    clearPushMark?: boolean
    /**
     * The mailbox was listed before its catch-up began: claimed only while
     * that holds. A run that began it since has let the listed cursor go, and
     * a position stored from that cursor would end the catch-up unread.
     */
    catchUpDue?: boolean
  } = {},
): Promise<string | null> {
  const until = new Date(now + READER_LEASE_MS).toISOString()
  const at = new Date(now).toISOString()
  const update = options.clearPushMark
    ? service.from('mail_connections').update({ reader_lease_until: until, reader_last_attempt_at: at, reader_push_pending_at: null })
    : service.from('mail_connections').update({ reader_lease_until: until, reader_last_attempt_at: at })
  let claim = update.eq('id', connection.id).eq('company_id', connection.company_id).lte('reader_lease_until', at)
  if (options.catchUpDue) claim = claim.is('backfill_from', null)
  const { data, error } = await claim.select('id')
  if (error) throw new Error(`mail reader claim failed: ${error.message}`)
  return ((data as Array<{ id: string }> | null) ?? []).length > 0 ? until : null
}

/** Give the mailbox back when the run ends, only while it still holds this run's lease. */
export async function releaseMailbox(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  heldUntil: string,
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({ reader_lease_until: LEASE_FREE })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
    .eq('reader_lease_until', heldUntil)
  if (error) throw new Error(`mail reader release failed: ${error.message}`)
}

/**
 * Every chosen mail of the answer is handled: the next read starts from its
 * nextCursor. `failures` are the attempts at mails outside it (the new mail
 * pass's), which stand.
 */
export async function saveReadPosition(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  position: { cursor: string; now: number; newestFiledAt: string | null; failures: Record<string, number> },
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({
      reader_cursor: position.cursor,
      reader_last_read_at: new Date(position.now).toISOString(),
      reader_last_error_code: null,
      reader_last_error_at: null,
      reader_next_read_at: null,
      reader_failures: position.failures,
      reader_newest_filed_at: position.newestFiledAt,
      reader_page_filed: [],
    })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
  if (error) throw new Error(`mail reader position save failed: ${error.message}`)
}

/**
 * A mailbox's new mail was read before it is caught up (the reader's new
 * mail pass): it was read now, and no wait stands, but its position, its
 * mark, and what its held answer filed, stay the stream's.
 */
export async function saveNewMailRead(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  read: { now: number; failures: Record<string, number> },
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({
      reader_last_read_at: new Date(read.now).toISOString(),
      reader_last_error_code: null,
      reader_last_error_at: null,
      reader_next_read_at: null,
      reader_failures: read.failures,
    })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
  if (error) throw new Error(`mail reader new mail read save failed: ${error.message}`)
}

/**
 * The first day of the company's oldest open fiscal year, the day the
 * reader's catch-up reads from; null when the company has none open (the
 * catch-up then starts FIRST_READ_LOOKBACK_DAYS back). Throws on a failed
 * read: a catch-up begins once, and one begun from the wrong day would leave
 * the rest of the year unread for good.
 */
export async function oldestOpenFiscalYearStart(service: SupabaseClient, companyId: string): Promise<string | null> {
  const { data, error } = await service
    .from('fiscal_periods')
    .select('period_start')
    .eq('company_id', companyId)
    .eq('is_closed', false)
    .order('period_start', { ascending: true })
    .limit(1)
  if (error) throw new Error(`mail reader fiscal year read failed: ${error.message}`)
  const start = (data?.[0] as { period_start?: unknown } | undefined)?.period_start
  return typeof start === 'string' ? start.slice(0, 10) : null
}

/**
 * The catch-up begins: the mailbox is read again from `from`, the held
 * answer and its failures let go. Once only: a mailbox whose catch-up began
 * is left as it is (false). What the door already filed is left out of the
 * re-read without a download (handledMessageIds).
 */
export async function startBackfill(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  from: string,
): Promise<boolean> {
  const { data, error } = await service
    .from('mail_connections')
    .update({ backfill_from: from, reader_cursor: null, reader_page_filed: [], reader_failures: {} })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
    .is('backfill_from', null)
    .select('id')
  if (error) throw new Error(`mail reader backfill start failed: ${error.message}`)
  return (data ?? []).length > 0
}

/** The catch-up reached the newest mail: from here the reader reads only what is new. */
export async function completeBackfill(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  now: number,
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({ backfill_completed_at: new Date(now).toISOString() })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
    .is('backfill_completed_at', null)
  if (error) throw new Error(`mail reader backfill completion failed: ${error.message}`)
}

/**
 * Connect refused the cursor: the mailbox is read again from `from`, as a
 * catch-up until it has reached the newest mail. So the mail that comes
 * meanwhile is read beside it, and one more refusal starts from the same day.
 */
export async function restartBackfill(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  from: string,
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({ reader_cursor: null, backfill_from: from, backfill_completed_at: null })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
  if (error) throw new Error(`mail reader restart failed: ${error.message}`)
}

/**
 * What stopped a read, when the mailbox may be read again (a Retry-After, or
 * a pause), and the mails still failing; the cursor stays where it was. With
 * `onlyForGrant` (the encrypted refresh token read at listing) nothing is
 * written over a mailbox connected again during the run.
 */
export async function recordReadFailure(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  failure: {
    code: string
    now: number
    nextReadAt: number | null
    failures: Record<string, number>
    pageFiled: string[]
    onlyForGrant?: string
  },
): Promise<void> {
  let update = service
    .from('mail_connections')
    .update({
      reader_last_error_code: failure.code,
      reader_last_error_at: new Date(failure.now).toISOString(),
      reader_next_read_at: failure.nextReadAt ? new Date(failure.nextReadAt).toISOString() : null,
      reader_failures: failure.failures,
      reader_page_filed: failure.pageFiled,
    })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
  if (failure.onlyForGrant) update = update.eq('encrypted_refresh_token', failure.onlyForGrant)
  const { error } = await update
  if (error) throw new Error(`mail reader failure record failed: ${error.message}`)
}

/**
 * A read that stopped to wait (the Inkorg's quota, the run's time), not a
 * failure: when it may go on and the mails still failing. The last error is
 * left as it was.
 */
export async function recordReadWait(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  wait: { nextReadAt: number | null; failures: Record<string, number>; pageFiled: string[] },
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({
      reader_next_read_at: wait.nextReadAt ? new Date(wait.nextReadAt).toISOString() : null,
      reader_failures: wait.failures,
      reader_page_filed: wait.pageFiled,
    })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
  if (error) throw new Error(`mail reader wait record failed: ${error.message}`)
}

/**
 * The messages among `ids` the reader already handled for the company: the
 * arrival (source 'mailbox', source_ref the provider's message id) the
 * reader recorded, by filing the whole mail through fileReceivedMail or by
 * giving it up. The receipt hunt records an arrival in the same place for a
 * mail it took one attachment of (and never the body), so a hunt's arrival
 * does not count: the reader files the whole mail, and the attachment the
 * hunt already holds joins it by content (uploadAndExtract's duplicate
 * check). The arrival keeps the first door's fetched_by, so a mail the hunt
 * met first is told by the history event its filing left
 * (InboundMailReceived, under the mail's own id), or while a catch-up runs
 * every read of the newest mail would file it once more. One query a page,
 * and one more for a page with a hunt's arrival on it.
 */
export async function handledMessageIds(service: SupabaseClient, companyId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { data, error } = await service
    .from('arrivals')
    .select('source_ref, fetched_by')
    .eq('company_id', companyId)
    .eq('source', 'mailbox')
    .in('source_ref', ids)
  if (error) throw new Error(`mail reader arrivals read failed: ${error.message}`)
  const handled = new Set<string>()
  const elsewhere = new Map<string, string>()
  for (const row of (data ?? []) as Array<{ source_ref: string; fetched_by: { label?: unknown } | null }>) {
    if (row.fetched_by?.label === MAILBOX_READER_ACTOR.label) handled.add(row.source_ref)
    else elsewhere.set(receivedMailHistoryId(receivedMailKey('mailbox', row.source_ref)), row.source_ref)
  }
  if (elsewhere.size === 0) return handled
  const { data: filings, error: filingsError } = await service
    .from('processing_history')
    .select('aggregate_id')
    .eq('company_id', companyId)
    .eq('aggregate_type', 'System')
    .in('aggregate_id', [...elsewhere.keys()])
    .eq('event_type', 'InboundMailReceived')
    // Over the day quota nothing of the mail was filed, and it is read again.
    .neq('payload->>outcome', 'rate_limited')
  if (filingsError) throw new Error(`mail reader filings read failed: ${filingsError.message}`)
  for (const { aggregate_id } of (filings ?? []) as Array<{ aggregate_id: string }>) {
    const id = elsewhere.get(aggregate_id)
    if (id) handled.add(id)
  }
  return handled
}

/** What the mailbox panel shows of the reader for one mailbox. */
export interface MailReaderStatus {
  consentedAt: string | null
  lastReadAt: string | null
  lastErrorCode: string | null
  nextReadAt: string | null
  /** The first day a catch-up still under way reads from (backfill_from); null when none runs. */
  catchUpFrom: string | null
}

/**
 * The reader's state of the company's mailboxes, by connection id, for the
 * mailbox panel. Read only while the company's mail_reader switch is on: the
 * columns come with migration 20261216204400, and a page whose switch is off
 * reads exactly what it read before.
 */
export async function readerStatusOf(
  service: SupabaseClient,
  companyId: string,
  ids: string[],
): Promise<Map<string, MailReaderStatus>> {
  if (ids.length === 0) return new Map()
  const { data, error } = await service
    .from('mail_connections')
    .select('id, reader_consented_at, reader_last_read_at, reader_last_error_code, reader_next_read_at, backfill_from, backfill_completed_at')
    .eq('company_id', companyId)
    .in('id', ids)
  if (error) throw new Error(`mail reader status read failed: ${error.message}`)
  return new Map(
    ((data ?? []) as Array<{
      id: string
      reader_consented_at: string | null
      reader_last_read_at: string | null
      reader_last_error_code: string | null
      reader_next_read_at: string | null
      backfill_from: string | null
      backfill_completed_at: string | null
    }>).map((row) => [
      row.id,
      {
        consentedAt: row.reader_consented_at,
        lastReadAt: row.reader_last_read_at,
        lastErrorCode: row.reader_last_error_code,
        nextReadAt: row.reader_next_read_at,
        catchUpFrom: row.backfill_completed_at === null ? row.backfill_from : null,
      },
    ]),
  )
}

export type ReaderConsentResult = 'ok' | 'not_found' | 'not_owner'

/**
 * The consent to scheduled reading of one mailbox, given or taken back. Only
 * the person who connected the mailbox decides it (connected_by), within the
 * company it belongs to. Taking it back stops the next run from reading the
 * mailbox; giving it starts the reading from where it left off. Recorded in
 * the audit log, safe columns only, like connecting and disconnecting.
 */
export async function setReaderConsent(
  service: SupabaseClient,
  params: { companyId: string; connectionId: string; userId: string; on: boolean; now: number },
): Promise<ReaderConsentResult> {
  const owner = await findConnectionOwner(service, params.companyId, params.connectionId)
  if (!owner) return 'not_found'
  if (owner.connectedBy !== params.userId) return 'not_owner'
  const at = params.on ? new Date(params.now).toISOString() : null
  const { data, error } = await service
    .from('mail_connections')
    .update({ reader_consented_at: at })
    .eq('id', params.connectionId)
    .eq('company_id', params.companyId)
    .eq('connected_by', params.userId)
    .select('email_address')
  if (error) throw new Error(`mail reader consent write failed: ${error.message}`)
  const row = ((data ?? []) as Array<{ email_address: string }>)[0]
  if (!row) return 'not_found'
  const { error: auditError } = await service.from('audit_log').insert({
    user_id: params.userId,
    company_id: params.companyId,
    action: 'UPDATE',
    table_name: 'mail_connections',
    record_id: params.connectionId,
    description: params.on
      ? `Automatisk läsning påslagen: ${row.email_address}`
      : `Automatisk läsning avslagen: ${row.email_address}`,
    old_state: null,
    new_state: { reader_consented_at: at },
  })
  if (auditError) {
    // The choice stands either way: a missing note is said loudly rather
    // than undoing what the person just decided.
    log.error('mail reader consent changed but the audit entry failed to write', {
      companyId: params.companyId,
      error: auditError.message,
    })
  }
  return 'ok'
}

/** The user a mail door files as: the company's owner (lib/intake/received-mail.ts, ReceivedMailTarget). */
export async function companyOwnerId(service: SupabaseClient, companyId: string): Promise<string | null> {
  const { data, error } = await service.from('companies').select('created_by').eq('id', companyId).maybeSingle()
  if (error) throw new Error(`company owner read failed: ${error.message}`)
  return (data as { created_by: string | null } | null)?.created_by ?? null
}

/** Company ids one owners read carries, so its URL stays short. */
const OWNERS_PER_READ = 100

/**
 * The owner of each of these companies (companyOwnerId), in a read per
 * OWNERS_PER_READ companies, for a run that covers every company. An
 * archived company, which nobody sees, and one without an owner are left
 * out: their mailboxes are not read.
 */
export async function companyOwnerIds(service: SupabaseClient, companyIds: readonly string[]): Promise<Map<string, string>> {
  const owners = new Map<string, string>()
  for (const ids of chunk([...new Set(companyIds)], OWNERS_PER_READ)) {
    const { data, error } = await service.from('companies').select('id, created_by').in('id', ids).is('archived_at', null)
    if (error) throw new Error(`company owners read failed: ${error.message}`)
    for (const row of (data ?? []) as Array<{ id: string; created_by: string | null }>) {
      if (row.created_by) owners.set(row.id, row.created_by)
    }
  }
  return owners
}
