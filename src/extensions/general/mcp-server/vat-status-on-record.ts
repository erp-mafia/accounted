/**
 * gnubok_vat_declaration_status without a live Skatteverket login: what
 * Accounted itself has on record for the period, marked as such.
 *
 * `submitted` and `decided` are Skatteverket's own answers, so they are null
 * here: a client that holds an older tools/list requires both keys. In the
 * live answer null means Skatteverket has nothing on file, and an agent that
 * reads it so files the period a second time, so the marker and the note come
 * before them and say why they are null. Nothing on record here is said in
 * words too: a declaration filed on skatteverket.se or from another program is
 * not known to Accounted until someone marks it.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveRedovisare, resolveRedovisningsperiod } from '@/extensions/general/skatteverket/lib/declaration-prep'
import { awaitingSignatureOf, signedFilingOf } from '@/extensions/general/skatteverket/lib/submission-state'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import { vatFilingAfterLock, vatLockOf } from '@/lib/skatteverket/inlamnat'
import { indexVatFilings, vatFilingKey } from '@/lib/vat/filing-record'
import { listVatFilings } from '@/lib/vat/filing-record-store'
import type { VatPeriodType } from '@/types'
import { skvReadSessionState, SKV_READ_NEXT } from './skv-connection-health'

export interface VatStatusOnRecord {
  redovisare: string
  redovisningsperiod: string
  skatteverket_read: 'not_connected'
  accounted_record: {
    /** The filing Accounted knows of; null is "not on record", never "not filed". */
    filing: { filed_on: string | null; source: 'skatteverket' | 'manual'; reference: string | null } | null
    /** A declaration locked for signing here that Accounted has not seen signed. */
    waiting_for_signature: { signing_url: string; locked_at: string | null } | null
  }
  note: string
  submitted: null
  decided: null
  next: typeof SKV_READ_NEXT
}

/** Throws when the record cannot be read, so the caller refuses instead of answering "not on record". */
export async function vatStatusOnRecord(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  input: { periodType: VatPeriodType; year: number; period: number },
): Promise<VatStatusOnRecord> {
  const redovisare = await resolveRedovisare(supabase, companyId)
  const redovisningsperiod = await resolveRedovisningsperiod(supabase, companyId, input)
  const recorded =
    indexVatFilings(await listVatFilings(supabase, companyId)).get(vatFilingKey(input.periodType, input.year, input.period)) ?? null
  const { data: stateRow, error: stateError } = await supabase
    .from('extension_data')
    .select('value')
    .eq('company_id', companyId)
    .eq('extension_id', 'skatteverket')
    .eq('key', `submission_${redovisningsperiod}`)
    .maybeSingle()
  if (stateError) throw dbError(stateError)
  const state: unknown = stateRow?.value ?? null

  const signed = signedFilingOf(state)
  const filing: VatStatusOnRecord['accounted_record']['filing'] = recorded
    ? { filed_on: recorded.filed_on, source: recorded.source, reference: recorded.reference ?? signed?.kvittensnummer ?? null }
    : signed
      ? {
          filed_on: signed.filedAt ? todayIsoStockholm(new Date(signed.filedAt)) : null,
          source: 'skatteverket',
          reference: signed.kvittensnummer,
        }
      : null

  // The status read records a signature before the kvittens cron takes the
  // lock away, so a lock whose own kvittens is on record waits for nothing.
  const lock = vatLockOf(state)
  const lockIsFiled =
    lock !== null &&
    recorded?.source === 'skatteverket' &&
    recorded.reference !== null &&
    vatFilingAfterLock([{ kvittensnummer: recorded.reference, filedAt: null }], lock) !== null
  const awaiting = lockIsFiled ? null : awaitingSignatureOf(state)

  return {
    redovisare,
    redovisningsperiod,
    skatteverket_read: 'not_connected',
    accounted_record: {
      filing,
      waiting_for_signature: awaiting
        ? { signing_url: awaiting.signeringsLank, locked_at: lock?.lockedAt ?? awaiting.updatedAt }
        : null,
    },
    note: [
      `Skatteverket was not asked: ${await skvReadSessionState(supabase, companyId, userId)}`,
      "submitted and decided are null for that reason, not because nothing is on file there. accounted_record is Accounted's own record.",
      filingSentence(filing),
      ...(awaiting
        ? [
            'A declaration for the period was locked for signing here and Accounted has not seen it signed. It may have been signed since: ask the user before sending them to signing_url, and do not say it is unfiled.',
          ]
        : []),
    ].join(' '),
    submitted: null,
    decided: null,
    next: SKV_READ_NEXT,
  }
}

function filingSentence(filing: VatStatusOnRecord['accounted_record']['filing']): string {
  if (!filing) {
    return 'No filing of the period is on record here. That does not mean it is not filed at Skatteverket: it may have been filed there directly or from another program, so do not tell the user it is unfiled, and ask them before filing it.'
  }
  const on = filing.filed_on ? ` on ${filing.filed_on}` : ''
  return filing.source === 'skatteverket'
    ? `The period is on record as filed${on}, confirmed by a Skatteverket kvittens.`
    : `The period is on record as filed${on}, recorded in Accounted without a Skatteverket kvittens.`
}
