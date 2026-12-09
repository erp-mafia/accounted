/**
 * The submission state stored for a momsdeklaration locked for signing
 * (`submission_<YYYYMM>`, status 'draft_locked'), written by both lock steps:
 * the one-click chain (vat-submit.ts, also behind an approved
 * submit_vat_declaration) and the step-by-step PUT /declaration/lock.
 *
 * Besides the signing link it records the lock itself: when it was taken
 * (`lockedAt`) and the kvittensnummer Skatteverket already had for the period
 * then (`kvittenserAtLock`, read from /inlamnat right after the lock). A
 * correction locked over a filed period meets the earlier filing on every
 * /inlamnat read until it is signed, and only these two tell the two apart
 * (vatFilingAfterLock in lib/skatteverket/inlamnat.ts, read by the kvittens
 * cron, the Moms page and SkatteverketPanel).
 *
 * The read is best effort: the lock has been taken at Skatteverket by then,
 * so a failed read never fails the lock, and the state is stored without the
 * list; the time then decides.
 */
import type { ExtensionContext } from '@/lib/extensions/types'
import type { VatPeriodType } from '@/types'
import { readVatFilings } from '@/lib/skatteverket/inlamnat'
import { skvRequest } from './api-client'

export interface LockedSubmissionFields {
  redovisare: string
  redovisningsperiod: string
  signeringsLank: string
  /** The picker params, so the kvittens cron can record the period without parsing redovisningsperiod. */
  periodType?: VatPeriodType
  year?: number
  period?: number
}

/**
 * The kvittensnummer of every filing Skatteverket has for the period, [] when
 * nothing is on file (404), or null when the read failed.
 */
async function kvittenserOnFile(
  ctx: Pick<ExtensionContext, 'supabase' | 'userId' | 'companyId' | 'log'>,
  redovisare: string,
  redovisningsperiod: string,
): Promise<string[] | null> {
  try {
    const response = await skvRequest(
      ctx.supabase, ctx.userId, ctx.companyId, 'GET', `/inlamnat/${redovisare}/${redovisningsperiod}`,
      { endpoint: 'inlamnat', agRegistreradId: redovisare, redovisningsperiod, okStatuses: [404], expectJson: true },
    )
    if (response.status === 404) return []
    if (!response.ok) {
      ctx.log.warn('filings on file at the lock could not be read', { redovisningsperiod, status: response.status })
      return null
    }
    const filings = readVatFilings(await response.json())
    // A filing without a kvittensnummer cannot be recognised later: without
    // the whole list the time decides.
    if (filings.some((filing) => filing.kvittensnummer === null)) return null
    return filings.map((filing) => filing.kvittensnummer as string)
  } catch (err) {
    ctx.log.warn('filings on file at the lock could not be read', {
      redovisningsperiod,
      message: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/**
 * The 'draft_locked' state for a lock Skatteverket answered at `lockedAt`,
 * as the JSON text the extension settings store.
 */
export async function lockedSubmissionState(
  ctx: Pick<ExtensionContext, 'supabase' | 'userId' | 'companyId' | 'log'>,
  fields: LockedSubmissionFields,
  lockedAt: Date,
): Promise<string> {
  const kvittenser = await kvittenserOnFile(ctx, fields.redovisare, fields.redovisningsperiod)
  return JSON.stringify({
    status: 'draft_locked',
    ...fields,
    lockedAt: lockedAt.toISOString(),
    ...(kvittenser ? { kvittenserAtLock: kvittenser } : {}),
    updatedAt: new Date().toISOString(),
  })
}
