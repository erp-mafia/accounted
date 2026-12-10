/**
 * The kontrolluppgifter a downloaded KU31 or KU20 file carried
 * (ku_file_identifiers), so every later file withdraws each one that no
 * longer holds.
 *
 * Skatteverket tells one kontrolluppgift from another by five identifiers:
 * the KU type, the uppgiftslämnare (201), the inkomstår (203), who it
 * concerns (215) and the specifikationsnummer (570). A file sent again with
 * the same identifiers replaces a kontrolluppgift; one a later file leaves
 * out stays at Skatteverket and is pre-filled in the recipient's
 * inkomstdeklaration. One filed that no longer holds (a cancelled dividend, a
 * recipient who dropped out, a corrected personnummer: "Ändrar du i en av
 * dessa rutor blir det en helt ny kontrolluppgift") is removed by a borttag:
 * "Fyll i alla identifikatorer som på den ursprungliga kontrolluppgiften.
 * Kryssa i ruta 205 för borttag. Fyll inte i några andra värden."
 * (Skatteverket, "Så rättar du en kontrolluppgift").
 *
 * The product sees what was downloaded, not what was uploaded. So every
 * identifier a downloaded file carried is kept, and every later file carries
 * a borttag for each one it no longer carries as a kontrolluppgift: the file
 * uploaded last leaves Skatteverket with what the registers hold now. An
 * owner or administrator can say the file that carried one was never filed;
 * no borttag goes out for it then.
 *
 * Service role only: the table holds the personnummer encrypted, copied from
 * party_person_private when the file is made, and decrypted only into the
 * file. Code deployed before the migration reads no identifiers and records
 * none (isMissingTableError).
 */
import { decryptStoredPersonalNumber } from '@/lib/auth/bankid'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { requireCompanyAdmin } from '@/lib/operations/access'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { createServiceClient } from '@/lib/supabase/server'

export type KuForm = 'KU31' | 'KU20'

/** A recipient a file carries as a kontrolluppgift: the party and its field 570. */
export interface KuCarried {
  party_id: string
  specification_number: number
}

/** A kontrolluppgift an earlier downloaded file carried that the next file withdraws. */
export interface KuWithdrawal {
  id: string
  /** Field 570 as the original carried it. */
  specification_number: number
  /** The personnummer masked; never the full one. */
  identity: string
  name: string
  /** The party the register named then; null when it is gone since. */
  party_id: string | null
  /** When the last downloaded file that carried it as a kontrolluppgift was made. */
  last_in_file_at: string
  /** When the last downloaded file that carried its borttag was made. */
  withdrawn_in_file_at: string | null
  /** An owner or administrator said the file that carried it was never filed: no borttag goes out. */
  never_filed: boolean
}

/** The identifiers a borttag repeats: who (215, 12 digits) and field 570, as on the original. */
export interface KuBorttagIdentity {
  id: string
  identity: string
  specification_number: number
}

interface StoredRow {
  id: string
  personnummer_encrypted: string
  personnummer_hmac: string
  personnummer_masked: string
  specification_number: number | string
  party_id: string | null
  recipient_name: string
  last_in_file_at: string
  withdrawn_in_file_at: string | null
  never_filed_at: string | null
}

async function storedRows(companyId: string, form: KuForm, year: number): Promise<StoredRow[]> {
  const { data, error } = await createServiceClient()
    .from('ku_file_identifiers')
    .select('id, personnummer_encrypted, personnummer_hmac, personnummer_masked, specification_number, party_id, recipient_name, last_in_file_at, withdrawn_in_file_at, never_filed_at')
    .eq('company_id', companyId)
    .eq('form', form)
    .eq('income_year', year)
  if (isMissingTableError(error)) return []
  if (error) throw new Error(`ku_file_identifiers read failed: ${error.message}`)
  return (data ?? []) as StoredRow[]
}

interface PartyIdentity {
  party_id: string
  personnummer_encrypted: string
  personnummer_hmac: string
  personnummer_masked: string
}

/** Each party's personnummer as party_person_private holds it (ciphertext, keyed HMAC, masked). */
async function partyIdentities(companyId: string, partyIds: readonly string[]): Promise<Map<string, PartyIdentity>> {
  const unique = [...new Set(partyIds)]
  if (unique.length === 0) return new Map()
  const { data, error } = await createServiceClient()
    .from('party_person_private')
    .select('party_id, personnummer_encrypted, personnummer_hmac, personnummer_masked')
    .eq('company_id', companyId)
    .in('party_id', unique)
    .not('personnummer_encrypted', 'is', null)
  if (error) throw new Error(`party_person_private read failed: ${error.message}`)
  return new Map(((data ?? []) as PartyIdentity[]).map((row) => [row.party_id, row]))
}

const key = (hmac: string, specificationNumber: number) => `${hmac}:${specificationNumber}`

/** The stored kontrolluppgifter of the year that a file with these recipients no longer carries. */
async function pendingRows(companyId: string, form: KuForm, year: number, carried: readonly KuCarried[]): Promise<StoredRow[]> {
  const rows = await storedRows(companyId, form, year)
  if (rows.length === 0) return []
  const identities = await partyIdentities(companyId, carried.map((c) => c.party_id))
  const carriedKeys = new Set<string>()
  for (const c of carried) {
    const identity = identities.get(c.party_id)
    if (identity) carriedKeys.add(key(identity.personnummer_hmac, c.specification_number))
  }
  return rows
    .filter((row) => !carriedKeys.has(key(row.personnummer_hmac, Number(row.specification_number))))
    .sort((a, b) => Number(a.specification_number) - Number(b.specification_number))
}

/**
 * What the next file withdraws: every kontrolluppgift an earlier downloaded
 * file carried that a file with these recipients does not (the ones said
 * never filed included, flagged, so the saying can be undone). Masked
 * identities only.
 */
export async function loadKuWithdrawals(companyId: string, form: KuForm, year: number, carried: readonly KuCarried[]): Promise<KuWithdrawal[]> {
  return (await pendingRows(companyId, form, year, carried)).map((row) => ({
    id: row.id,
    specification_number: Number(row.specification_number),
    identity: row.personnummer_masked,
    name: row.recipient_name,
    party_id: row.party_id,
    last_in_file_at: row.last_in_file_at,
    withdrawn_in_file_at: row.withdrawn_in_file_at,
    never_filed: row.never_filed_at !== null,
  }))
}

/**
 * The withdrawals as the v1 API and MCP answer them: without the row id. Only
 * the app acts on a withdrawal (PATCH /api/bolaget/capital/ku-withdrawals/{id}
 * is UI only), so the machine surface gets no id it could not use.
 */
export function kuWithdrawalsForApi(withdrawals: readonly KuWithdrawal[]): Array<Omit<KuWithdrawal, 'id'>> {
  return withdrawals.map(({ id: _id, ...withdrawal }) => withdrawal)
}

/**
 * The borttag a file with these recipients carries, with the personnummer
 * decrypted for the file: every withdrawal not said never filed. Null when a
 * stored personnummer does not read (the file cannot carry its borttag).
 */
export async function loadKuBorttag(companyId: string, form: KuForm, year: number, carried: readonly KuCarried[]): Promise<KuBorttagIdentity[] | null> {
  const out: KuBorttagIdentity[] = []
  for (const row of await pendingRows(companyId, form, year, carried)) {
    if (row.never_filed_at !== null) continue
    let identity: string
    try {
      identity = decryptStoredPersonalNumber(row.personnummer_encrypted).replace('-', '')
    } catch {
      // Surfaced, not ignored: the caller refuses the file (KU31/KU20_BORTTAG_UNREADABLE),
      // since a file without this borttag would leave the old kontrolluppgift standing.
      return null
    }
    if (!/^\d{12}$/.test(identity)) return null
    out.push({ id: row.id, identity, specification_number: Number(row.specification_number) })
  }
  return out
}

/**
 * After a file is made: every recipient it carried as a kontrolluppgift is
 * recorded (or its record renewed: carried again, nothing withdrawn and not
 * said never filed), and every borttag it carried is stamped. The
 * personnummer is copied from party_person_private, the register the file
 * was made from. A failure is logged, never thrown: the file is already made.
 */
export async function recordKuFile(
  ctx: Pick<OperationContext, 'companyId' | 'log'>,
  form: KuForm,
  year: number,
  carried: ReadonlyArray<KuCarried & { name: string }>,
  withdrawnIds: readonly string[],
  now: Date = new Date(),
): Promise<void> {
  const at = now.toISOString()
  const service = createServiceClient()
  try {
    const identities = await partyIdentities(ctx.companyId, carried.map((c) => c.party_id))
    const rows = carried.flatMap((c) => {
      const identity = identities.get(c.party_id)
      if (!identity) return []
      return [{
        company_id: ctx.companyId,
        form,
        income_year: year,
        personnummer_encrypted: identity.personnummer_encrypted,
        personnummer_hmac: identity.personnummer_hmac,
        personnummer_masked: identity.personnummer_masked,
        specification_number: c.specification_number,
        party_id: c.party_id,
        recipient_name: c.name.slice(0, 200),
        last_in_file_at: at,
        withdrawn_in_file_at: null,
        never_filed_at: null,
        never_filed_by: null,
      }]
    })
    if (rows.length > 0) {
      const { error } = await service
        .from('ku_file_identifiers')
        .upsert(rows, { onConflict: 'company_id,form,income_year,personnummer_hmac,specification_number' })
      if (isMissingTableError(error)) return
      if (error) throw new Error(error.message)
    }
    if (withdrawnIds.length > 0) {
      const { error } = await service
        .from('ku_file_identifiers')
        .update({ withdrawn_in_file_at: at })
        .eq('company_id', ctx.companyId)
        .in('id', [...withdrawnIds])
      if (isMissingTableError(error)) return
      if (error) throw new Error(error.message)
    }
  } catch (err) {
    ctx.log.warn('[bolaget] KU file made but its identifiers not recorded', { companyId: ctx.companyId, form, year, error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * An owner or administrator says the downloaded file that carried a
 * withdrawn kontrolluppgift was never filed (never_filed true): no borttag
 * goes out for it. False takes that back.
 */
export async function setKuWithdrawalNeverFiled(
  ctx: OperationContext,
  id: string,
  neverFiled: boolean,
): Promise<OperationOutcome<{ id: string; never_filed: boolean }>> {
  const forbidden = await requireCompanyAdmin(ctx, 'Bara ägare och administratörer kan ändra vad kontrolluppgiftsfilen tar bort.')
  if (forbidden) return forbidden
  const { data, error } = await createServiceClient()
    .from('ku_file_identifiers')
    .update(neverFiled ? { never_filed_at: new Date().toISOString(), never_filed_by: ctx.userId } : { never_filed_at: null, never_filed_by: null })
    .eq('id', id)
    .eq('company_id', ctx.companyId)
    .select('id')
    .maybeSingle()
  if (isMissingTableError(error) || (!error && !data)) return { ok: false, code: 'NOT_FOUND' }
  if (error) throw new Error(`ku_file_identifiers update failed: ${error.message}`)
  return { ok: true, data: { id, never_filed: neverFiled } }
}
