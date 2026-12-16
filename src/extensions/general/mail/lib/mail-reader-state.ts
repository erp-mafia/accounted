/**
 * What the mail reader keeps per connected mailbox (mail_connections, the
 * reader_* columns of migration 20261216204400): its place in the mailbox,
 * its last read and last failure, when it may read again, and the lease that
 * keeps two runs off one mailbox.
 *
 * Service role only, like every reader of mail_connections (connections.ts):
 * there is no RLS on this path, so every statement names the company.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { listActiveConnections, type MailConnectionRow } from './connections'

/** A mailbox the reader may read: a usable Gmail grant and where the reader is in it. */
export interface ReadableMailbox {
  connection: MailConnectionRow
  /** Connect's nextCursor of the last answer filed in full; null before the first read. */
  cursor: string | null
  lastReadAt: string | null
  /** No read before this instant (a Retry-After); null when free to read. */
  nextReadAt: string | null
}

/**
 * The company's mailboxes the reader may read. The connections a search may
 * use (listActiveConnections: active, and a grant without the Gmail scope
 * parked as needing a reconnect), Gmail only, with the reader's state.
 */
export async function listReadableMailboxes(service: SupabaseClient, companyId: string): Promise<ReadableMailbox[]> {
  const connections = (await listActiveConnections(service, companyId)).filter((c) => c.provider === 'gmail')
  if (connections.length === 0) return []
  const { data, error } = await service
    .from('mail_connections')
    .select('id, reader_cursor, reader_last_read_at, reader_next_read_at')
    .eq('company_id', companyId)
    .in(
      'id',
      connections.map((c) => c.id),
    )
  if (error) throw new Error(`mail reader state read failed: ${error.message}`)
  const states = new Map(
    ((data ?? []) as Array<{
      id: string
      reader_cursor: string | null
      reader_last_read_at: string | null
      reader_next_read_at: string | null
    }>).map((row) => [row.id, row]),
  )
  return connections.flatMap((connection) => {
    const state = states.get(connection.id)
    if (!state) return []
    return [
      {
        connection,
        cursor: state.reader_cursor,
        lastReadAt: state.reader_last_read_at,
        nextReadAt: state.reader_next_read_at,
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
 * digital_mailbox_connections.receive_sync_lease_until). Answers the lease
 * this run holds, or null while another run holds the mailbox.
 */
export async function claimMailbox(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  now: number,
): Promise<string | null> {
  const until = new Date(now + READER_LEASE_MS).toISOString()
  const { data, error } = await service
    .from('mail_connections')
    .update({ reader_lease_until: until })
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

/** Every chosen mail of the answer is filed: the next read starts from its nextCursor. */
export async function saveReadPosition(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  cursor: string,
  now: number,
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({
      reader_cursor: cursor,
      reader_last_read_at: new Date(now).toISOString(),
      reader_last_error_code: null,
      reader_last_error_at: null,
      reader_next_read_at: null,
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

/** What stopped a read, and when the mailbox may be read again (a Retry-After); the cursor stays where it was. */
export async function recordReadFailure(
  service: SupabaseClient,
  connection: Pick<MailConnectionRow, 'id' | 'company_id'>,
  failure: { code: string; now: number; nextReadAt?: number | null },
): Promise<void> {
  const { error } = await service
    .from('mail_connections')
    .update({
      reader_last_error_code: failure.code,
      reader_last_error_at: new Date(failure.now).toISOString(),
      reader_next_read_at: failure.nextReadAt ? new Date(failure.nextReadAt).toISOString() : null,
    })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
  if (error) throw new Error(`mail reader failure record failed: ${error.message}`)
}

/** The user a mail door files as: the company's owner (lib/intake/received-mail.ts, ReceivedMailTarget). */
export async function companyOwnerId(service: SupabaseClient, companyId: string): Promise<string | null> {
  const { data, error } = await service.from('companies').select('created_by').eq('id', companyId).maybeSingle()
  if (error) throw new Error(`company owner read failed: ${error.message}`)
  return (data as { created_by: string | null } | null)?.created_by ?? null
}
