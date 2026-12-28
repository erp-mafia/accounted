/**
 * A payment the bank reports unsigned that may be signed all the same.
 *
 * One BankID signs every payment of a signing, and how it ended may never
 * reach us: the payments then read as ones nobody signed. When another payment
 * of the signing was signed or paid, or is one the bank does not find
 * (isNotFoundAtBank), the BankID probably finished, and then this one leaves on
 * its payment day too, whatever the bank last answered about it.
 *
 * So every reader takes it for signed: it is not offered to be signed again,
 * nobody is asked to cancel it as never signed, it covers the tax it pays, its
 * invoice is not settled another way and its debit is linked to it. When a
 * person may let go of one is lifecycle.ts's answer (heldAsMaybeSigned), from
 * the same reads.
 */

import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { isNotFoundAtBank, type NotFoundAtBankFields } from './status'

interface InSigning {
  id: string
  batch_id?: string | null
}

/** Another payment of an order's signing, as far as it tells what may have become of the order. */
export interface SignedTogether extends InSigning, NotFoundAtBankFields {
  signed_at: string | null
  second_signature_wait_ended_at: string | null
}

/**
 * The other payments of each order's signing, and of the ones it was in before
 * it was signed again (rebatched), by the order's id: their BankID may have
 * signed it too. Orders in no signing are left out, and nothing is read
 * without one. Throws on a failed read: not known is not none.
 */
export async function readSignedTogether(client: SupabaseDataClient, companyId: string, orders: readonly InSigning[]): Promise<Map<string, SignedTogether[]>> {
  const signingsOf = new Map<string, Set<string>>()
  for (const { id, batch_id } of orders) if (batch_id) signingsOf.set(id, new Set([batch_id]))
  if (signingsOf.size === 0) return new Map()
  const moves = await readInSlices<{ payment_order_id: string; detail: { from_batch_id?: string } | null }>([...signingsOf.keys()], async (ids) => ({
    data: await fetchAllRows(({ from, to }) =>
      client
        .from('payment_order_events')
        .select('payment_order_id, detail')
        .eq('company_id', companyId)
        .in('payment_order_id', ids)
        .eq('event_type', 'rebatched')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    error: null,
  }))
  if (moves.error) throw moves.error
  for (const { payment_order_id, detail } of moves.data) {
    if (detail?.from_batch_id) signingsOf.get(payment_order_id)?.add(detail.from_batch_id)
  }
  const held = await readInSlices<SignedTogether>([...new Set([...signingsOf.values()].flatMap((ids) => [...ids]))], async (ids) => ({
    data: await fetchAllRows(({ from, to }) =>
      client
        .from('payment_orders')
        .select('id, batch_id, status, signed_at, second_signature_wait_ended_at, provider_payment_id, provider_status_at, provider_not_found_at')
        .eq('company_id', companyId)
        .in('batch_id', ids)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    error: null,
  }))
  if (held.error) throw held.error
  const bySigning = new Map<string, SignedTogether[]>()
  for (const order of held.data) {
    if (order.batch_id) bySigning.set(order.batch_id, [...(bySigning.get(order.batch_id) ?? []), order])
  }
  return new Map(
    [...signingsOf].map(([id, signings]) => [id, [...signings].flatMap((signing) => bySigning.get(signing) ?? []).filter((other) => other.id !== id)]),
  )
}

/** Whether a payment says that the BankID of its signing finished, or may have: signed, paid, or one the bank does not find. */
export function saysSigned(other: SignedTogether): boolean {
  return Boolean(other.signed_at) || other.status === 'executed' || isNotFoundAtBank(other)
}

/** Those of the orders, by id, that the bank reports unsigned and that may be signed all the same. Throws as readSignedTogether does. */
export async function maybeSignedOrders(
  client: SupabaseDataClient,
  companyId: string,
  orders: ReadonlyArray<InSigning & NotFoundAtBankFields>,
): Promise<ReadonlySet<string>> {
  const unsigned = orders.filter((order) => order.status === 'submitted' && order.provider_payment_id && !isNotFoundAtBank(order))
  const together = await readSignedTogether(client, companyId, unsigned)
  return new Set([...together].filter(([, others]) => others.some(saysSigned)).map(([id]) => id))
}

/** The orders, each of those marked maybe_signed, for a rule that reads one order at a time. */
export async function markMaybeSigned<T extends InSigning & NotFoundAtBankFields>(
  client: SupabaseDataClient,
  companyId: string,
  orders: readonly T[],
): Promise<Array<T & { maybe_signed?: boolean }>> {
  const maybe = await maybeSignedOrders(client, companyId, orders)
  return orders.map((order) => (maybe.has(order.id) ? { ...order, maybe_signed: true } : order))
}
