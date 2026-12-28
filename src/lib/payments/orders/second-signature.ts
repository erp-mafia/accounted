/**
 * A payment the bank holds for another signatory (awaiting_second_signer)
 * and where that signature is given. The bank says it with the status, and
 * the provider adapter reads it (ProviderPaymentState.secondSignatureViaApi):
 * at SEB the first BankID leaves the payments waiting within seconds, and the
 * other signatory signs the same basket or payment through a new
 * authorisation under their own PSU-ID (startSecondSignature in signing.ts).
 * Otherwise the signature is given in the bank's online bank, as before.
 *
 * The answer is kept on the order's record: applyProviderState writes it
 * with the move to awaiting_second_signer, which happens once per order.
 * Every reader (the list, the signing's view, the link and its page, the
 * start itself) applies the one rule below.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { isCancelledWithoutTheBank } from './status'
import type { PaymentOrderBatchRow, PaymentOrderRow } from './types'

/**
 * The answer to whoever would give the second signature here (startSecondSignature,
 * a signing link over the payments) when it would sign a payment a person let go
 * of (signingsWithOneLetGo), which may have been made anew since: it is given
 * nowhere, and the payments left are cancelled and made anew.
 */
export const SECOND_SIGNATURE_SIGNS_ONE_LET_GO = {
  ok: false,
  code: 'PAYMENT_SIGNING_NOT_REPEATABLE',
  messageSv: 'En annan betalning i samma signering har släppts här, och den andra signeringen gäller alla. Signera därför inte, heller inte i internetbanken. Avbryt betalningarna som är kvar under Betalningar och gör nya.',
  messageEn: 'Another payment in the same signing was let go here, and the second signature covers them all. So do not sign, not in the online bank either. Cancel the payments that are left under Payments and make new ones.',
} as const

/** The answer when the bank does not find one of them (isNotFoundAtBank): the online bank takes the signature all the same, whatever a person has answered here. */
export const SECOND_SIGNATURE_WITH_ONE_NOT_FOUND = {
  ok: false,
  code: 'PAYMENT_NOT_FOUND_AT_BANK',
  messageSv: 'Banken hittar inte en av betalningarna i signeringen, så den andra signeringen startas inte här. Den andra firmatecknaren signerar i internetbanken i stället. Svara under Betalningar, Hantera, om betalningen som banken inte hittar finns där.',
  messageEn: 'The bank cannot find one of the payments in the signing, so the second signature is not started here. The other signatory signs in the online bank instead. Answer under Payments, Settle, whether the payment the bank cannot find is there.',
} as const

/** The orders, of those given, whose move to awaiting_second_signer recorded that the bank takes the second signature through the API. */
export async function secondSignatureViaApi(reader: SupabaseClient, companyId: string, orderIds: readonly string[]): Promise<Set<string>> {
  const viaApi = new Set<string>()
  if (orderIds.length === 0) return viaApi
  const { data, error } = await reader
    .from('payment_order_events')
    .select('payment_order_id, detail')
    .eq('company_id', companyId)
    .eq('event_type', 'status_changed')
    .eq('to_status', 'awaiting_second_signer')
    .in('payment_order_id', [...orderIds])
  if (error) throw error
  for (const row of (data ?? []) as Array<{ payment_order_id: string | null; detail: { second_signature_via_api?: unknown } | null }>) {
    if (row.payment_order_id && row.detail?.second_signature_via_api === true) viaApi.add(row.payment_order_id)
  }
  return viaApi
}

/**
 * The rule: the second signature of a signing is given here when the bank
 * said the API for every payment of it that waits. It signs the whole basket
 * at once, so one answer covers them all.
 */
export function secondSignatureHere(waiting: readonly string[], viaApi: ReadonlySet<string>): boolean {
  return waiting.length > 0 && waiting.every((id) => viaApi.has(id))
}

/**
 * Those of the signings with a payment that a person let go of here without
 * the bank having ended it (isCancelledWithoutTheBank). The second signature
 * would sign that one too, so no reader asks for it
 * (SECOND_SIGNATURE_SIGNS_ONE_LET_GO).
 */
export async function signingsWithOneLetGo(reader: SupabaseClient, companyId: string, batchIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (batchIds.length === 0) return new Set()
  const { data, error } = await readInSlices<Pick<PaymentOrderRow, 'batch_id' | 'status' | 'provider_payment_id' | 'provider_status'>>([...new Set(batchIds)], async (ids) => ({
    data: await fetchAllRows(({ from, to }) =>
      reader
        .from('payment_orders')
        .select('batch_id, status, provider_payment_id, provider_status')
        .eq('company_id', companyId)
        .in('batch_id', ids)
        .eq('status', 'cancelled')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    error: null,
  }))
  if (error) throw error
  return new Set(data.filter(isCancelledWithoutTheBank).flatMap((order) => order.batch_id ?? []))
}

/**
 * A second signature started since the signing's last BankID finalised
 * (startSecondSignature): the batch's current authorisation is the other
 * signatory's, and the poll follows it. The batch stays
 * awaiting_second_signer throughout; a finalised poll sets signed_at, a
 * failed one clears signing_started_at (no BankID runs any more).
 */
export function secondSignatureOpen(
  batch: Pick<PaymentOrderBatchRow, 'status' | 'provider_authorisation_id' | 'signing_started_at' | 'signed_at'>,
): boolean {
  if (batch.status !== 'awaiting_second_signer' || !batch.provider_authorisation_id || !batch.signing_started_at) return false
  const signedAt = batch.signed_at ? Date.parse(batch.signed_at) : Number.NEGATIVE_INFINITY
  return Date.parse(batch.signing_started_at) > signedAt
}
