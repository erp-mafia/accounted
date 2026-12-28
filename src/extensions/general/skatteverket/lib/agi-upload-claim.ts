/**
 * One AGI upload at a time per company and period, and a trace of one that
 * got no answer.
 *
 * Skatteverket answers an upload (POST /underlag) with the inlämningsId that
 * a later upload removes it by (agi-submit.ts, removeSupersededInlamning).
 * Two sends at once would both find nothing to remove and both upload, and an
 * upload whose answer is lost leaves a draft nobody has an id for. Uploads to
 * an unsigned period add up, so a person the next underlag leaves out would
 * then still be in the draft that is signed. No call of Skatteverket's lists
 * a period's inlämningar with their ids: the trace has to be left before the
 * upload.
 *
 * The claim is one extension_data row per period, taken by an insert (the
 * key is unique per company) or by a compare-and-set on the row's own claim
 * id, and let go when Skatteverket has answered. One without an answer stays
 * and decides what the next send may do: the same underlag may go again (an
 * individuppgift replaces the one with the same identity), a changed one is
 * stopped once and the person asked to clear the draft in the e-tjänst.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { createLogger } from '@/lib/logger'

const log = createLogger('agi-upload-claim')

/** The extension_data key of the period's upload claim. */
export function agiUploadKey(period: string): string {
  return `agi_upload_${period}`
}

/**
 * How long a claim says "under way": the removal, a token refresh and the
 * upload each give up within 15 s. An older one belongs to a request that
 * died, so its upload got no answer.
 */
export const AGI_UPLOAD_UNDER_WAY_MS = 2 * 60 * 1000

interface StoredClaim {
  claim: string
  claimedAt: string
  /** sha256 of the underlag sent. */
  underlag: string
  /** Skatteverket gave this upload, or an earlier one of the same underlag, no answer. */
  unanswered: boolean
}

export type AgiUploadClaim =
  /** The upload may go. `settle` once its answer, or that none came, is known. */
  | { ok: true; settle: (outcome: 'answered' | 'unanswered') => Promise<void> }
  /** Another send holds the period. */
  | { ok: false; reason: 'under_way' }
  /** An earlier upload of another underlag got no answer. Told once: the next send goes. */
  | { ok: false; reason: 'earlier_unanswered' }

export async function claimAgiUpload(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  period: string,
  xml: string,
): Promise<AgiUploadClaim> {
  const key = agiUploadKey(period)
  const table = () => supabase.from('extension_data')
  const mine: StoredClaim = {
    claim: randomUUID(),
    claimedAt: new Date().toISOString(),
    underlag: createHash('sha256').update(xml).digest('hex'),
    unanswered: false,
  }
  const held = (earlierUnanswered: boolean): AgiUploadClaim => ({
    ok: true,
    settle: async (outcome) => {
      const answered = outcome === 'answered' && !earlierUnanswered
      const { error } = await (answered ? table().delete() : table().update({ value: { ...mine, unanswered: true } }))
        .eq('company_id', companyId)
        .eq('extension_id', 'skatteverket')
        .eq('key', key)
        .eq('value->>claim', mine.claim)
      // The upload's own outcome is what the caller has to tell. A claim left
      // as it is reads as unanswered once its time is up.
      if (error) log.warn('the AGI upload claim could not be settled', { companyId, period, outcome, message: error.message })
    },
  })

  const { error: insertError } = await table().insert({
    company_id: companyId,
    extension_id: 'skatteverket',
    key,
    user_id: userId,
    value: mine,
  })
  if (!insertError) return held(false)
  if (insertError.code !== '23505') throw dbError(insertError, 'AGI upload claim')

  const { data, error } = await table()
    .select('value')
    .eq('company_id', companyId)
    .eq('extension_id', 'skatteverket')
    .eq('key', key)
    .maybeSingle()
  if (error) throw dbError(error, 'AGI upload claim read')
  const stored = (data?.value ?? null) as StoredClaim | null
  // Let go between the insert and the read: that send was under way just now.
  if (!stored) return { ok: false, reason: 'under_way' }
  if (!stored.unanswered && Date.now() - Date.parse(stored.claimedAt) < AGI_UPLOAD_UNDER_WAY_MS) return { ok: false, reason: 'under_way' }

  const same = stored.underlag === mine.underlag
  const { data: taken, error: takeError } = await (same ? table().update({ value: mine }) : table().delete())
    .eq('company_id', companyId)
    .eq('extension_id', 'skatteverket')
    .eq('key', key)
    .eq('value->>claim', stored.claim)
    .select('id')
  if (takeError) throw dbError(takeError, 'AGI upload claim')
  if ((taken ?? []).length === 0) return { ok: false, reason: 'under_way' }
  return same ? held(true) : { ok: false, reason: 'earlier_unanswered' }
}
