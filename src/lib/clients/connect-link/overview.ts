/**
 * The Kopplat column of the byrå's client list: per client, whether the bank,
 * Skatteverket and Kivra are connected, and how far the latest client connect
 * link got. Read for every client in a few queries (never one company at a
 * time), best-effort like the list's other columns.
 *
 * The states mean what the link page's steps mean (./steps.ts), read in bulk:
 * an active bank connection, the ombud appointment (ombudAppointment, through
 * the Skatteverket extension's page services) and the Kivra receive state.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getSkatteverketOmbudAppointments } from '@/lib/skatteverket/ombud-access'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { latestClientLinks } from './links'

export interface ClientConnectCell {
  bank: boolean
  skatteverket: 'appointed' | 'waiting' | 'none'
  kivra: 'active' | 'waiting' | 'none'
  /** The latest link not ended by a newer one; null when none was sent. */
  link: { sentAt: string; openedAt: string | null; finishedAt: string | null; expired: boolean; asksKyc: boolean } | null
}

export async function loadClientConnectCells(
  supabase: SupabaseClient,
  service: SupabaseClient,
  companyIds: readonly string[],
  now: number = Date.now(),
): Promise<Record<string, ClientConnectCell>> {
  const ids = [...new Set(companyIds)]
  if (ids.length === 0) return {}

  const [banks, mailboxes, appointments, links] = await Promise.all([
    readInSlices<{ company_id: string }>(ids, async (slice) => ({
      data: await fetchAllRows<{ company_id: string }>(({ from, to }) =>
        service.from('bank_connections').select('company_id').in('company_id', slice).eq('status', 'active').order('id').range(from, to),
      ),
      error: null,
    })),
    readInSlices<{ company_id: string; receive_state: string | null }>(ids, async (slice) => ({
      data: await fetchAllRows<{ company_id: string; receive_state: string | null }>(({ from, to }) =>
        service
          .from('digital_mailbox_connections')
          .select('company_id, receive_state')
          .in('company_id', slice)
          .eq('provider', 'kivra')
          .order('id')
          .range(from, to),
      ),
      error: null,
    })),
    getSkatteverketOmbudAppointments(ids),
    latestClientLinks(supabase, ids),
  ])
  if (banks.error) throw new Error(`bank connections read failed: ${banks.error.message}`)
  if (mailboxes.error) throw new Error(`mailbox connections read failed: ${mailboxes.error.message}`)

  const withBank = new Set(banks.data.map((row) => row.company_id))
  const kivra = new Map(mailboxes.data.map((row) => [row.company_id, row.receive_state]))
  const cells: Record<string, ClientConnectCell> = {}
  for (const id of ids) {
    const appointment = appointments.get(id)?.state
    const receive = kivra.get(id)
    const link = links.get(id)
    cells[id] = {
      bank: withBank.has(id),
      skatteverket: appointment === 'appointed' ? 'appointed' : appointment === 'waiting' ? 'waiting' : 'none',
      kivra: receive === 'active' ? 'active' : receive === 'pending' ? 'waiting' : 'none',
      link: link
        ? {
            sentAt: link.created_at,
            openedAt: link.opened_at,
            finishedAt: link.finished_at,
            expired: Date.parse(link.expires_at) <= now,
            asksKyc: link.steps.includes('kyc'),
          }
        : null,
    }
  }
  return cells
}
