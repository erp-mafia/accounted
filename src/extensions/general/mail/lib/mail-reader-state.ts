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
import { listActiveConnections, type MailConnectionRow } from './connections'

/** A mailbox the reader may read: a usable Gmail grant whose owner consented, and where the reader is in it. */
export interface ReadableMailbox {
  connection: MailConnectionRow
  /** Connect's nextCursor of the last answer handled in full; null before the first read. */
  cursor: string | null
  lastReadAt: string | null
  lastAttemptAt: string | null
  /** No read before this instant; null when free to read. */
  nextReadAt: string | null
  /** Attempts so far of chosen mails that failed to file, by message id. */
  failures: Record<string, number>
  /** When the provider received the newest mail the reader filed from this mailbox. */
  newestFiledAt: string | null
}

/** The stored failures, as counts by message id; anything else reads as none. */
function failuresOf(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, number> = {}
  for (const [id, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count === 'number' && Number.isInteger(count) && count > 0) out[id] = count
  }
  return out
}

/**
 * The company's mailboxes the reader may read: the connections a search may
 * use (listActiveConnections: active, and a grant without the Gmail scope
 * parked as needing a reconnect), Gmail only, and only those whose
 * reader_consented_at is set. The company switch alone never reads a
 * colleague's mailbox: the person who connected it agrees first, in the
 * consent that comes with the new privacy text (to be set where a mailbox is
 * connected, extensions/general/mail/index.ts; nothing sets it yet).
 */
export async function listReadableMailboxes(service: SupabaseClient, companyId: string): Promise<ReadableMailbox[]> {
  const connections = (await listActiveConnections(service, companyId)).filter((c) => c.provider === 'gmail')
  if (connections.length === 0) return []
  const { data, error } = await service
    .from('mail_connections')
    .select(
      'id, reader_consented_at, reader_cursor, reader_last_read_at, reader_last_attempt_at, reader_next_read_at, reader_failures, reader_newest_filed_at',
    )
    .eq('company_id', companyId)
    .in(
      'id',
      connections.map((c) => c.id),
    )
    .not('reader_consented_at', 'is', null)
  if (error) throw new Error(`mail reader state read failed: ${error.message}`)
  const states = new Map(
    ((data ?? []) as Array<{
      id: string
      reader_consented_at: string | null
      reader_cursor: string | null
      reader_last_read_at: string | null
      reader_last_attempt_at: string | null
      reader_next_read_at: string | null
      reader_failures: unknown
      reader_newest_filed_at: string | null
    }>).map((row) => [row.id, row]),
  )
  return connections.flatMap((connection) => {
    const state = states.get(connection.id)
    if (!state?.reader_consented_at) return []
    return [
      {
        connection,
        cursor: state.reader_cursor,
        lastReadAt: state.reader_last_read_at,
        lastAttemptAt: state.reader_last_attempt_at,
        nextReadAt: state.reader_next_read_at,
        failures: failuresOf(state.reader_failures),
        newestFiledAt: state.reader_newest_filed_at,
      },
    ]
  })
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
): Promise<string | null> {
  const until = new Date(now + READER_LEASE_MS).toISOString()
  const { data, error } = await service
    .from('mail_connections')
    .update({ reader_lease_until: until, reader_last_attempt_at: new Date(now).toISOString() })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
    .lte('reader_lease_until', new Date(now).toISOString())
    .select('id')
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

/** Every chosen mail of the answer is handled: the next read starts from its nextCursor. */
export async function saveReadPosition(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  position: { cursor: string; now: number; newestFiledAt: string | null },
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({
      reader_cursor: position.cursor,
      reader_last_read_at: new Date(position.now).toISOString(),
      reader_last_error_code: null,
      reader_last_error_at: null,
      reader_next_read_at: null,
      reader_failures: {},
      reader_newest_filed_at: position.newestFiledAt,
    })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
  if (error) throw new Error(`mail reader position save failed: ${error.message}`)
}

/** Connect refused the cursor: the next read starts again from a day (mail-reader.ts, readSince). */
export async function forgetReadPosition(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({ reader_cursor: null })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
  if (error) throw new Error(`mail reader position reset failed: ${error.message}`)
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
    newestFiledAt: string | null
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
      reader_newest_filed_at: failure.newestFiledAt,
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
  wait: { nextReadAt: number | null; failures: Record<string, number>; newestFiledAt: string | null },
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({
      reader_next_read_at: wait.nextReadAt ? new Date(wait.nextReadAt).toISOString() : null,
      reader_failures: wait.failures,
      reader_newest_filed_at: wait.newestFiledAt,
    })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
  if (error) throw new Error(`mail reader wait record failed: ${error.message}`)
}

/**
 * The messages among `ids` the mailbox door already handled for the company:
 * an arrival (source 'mailbox', source_ref the provider's message id) is
 * recorded for every mail fileReceivedMail filed or recorded, for one the
 * reader gave up on, and for one the receipt hunt took from the same mailbox
 * (one arrival per message, lib/intake/received-mail.ts). One query a page.
 */
export async function handledMessageIds(service: SupabaseClient, companyId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { data, error } = await service
    .from('arrivals')
    .select('source_ref')
    .eq('company_id', companyId)
    .eq('source', 'mailbox')
    .in('source_ref', ids)
  if (error) throw new Error(`mail reader arrivals read failed: ${error.message}`)
  return new Set(((data ?? []) as Array<{ source_ref: string }>).map((row) => row.source_ref))
}

/** The user a mail door files as: the company's owner (lib/intake/received-mail.ts, ReceivedMailTarget). */
export async function companyOwnerId(service: SupabaseClient, companyId: string): Promise<string | null> {
  const { data, error } = await service.from('companies').select('created_by').eq('id', companyId).maybeSingle()
  if (error) throw new Error(`company owner read failed: ${error.message}`)
  return (data as { created_by: string | null } | null)?.created_by ?? null
}
