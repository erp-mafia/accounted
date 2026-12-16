import { getErrorMessage, getResponseErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { notifySessionExpired } from '@/lib/auth/session-timeout-shared'
import { uploadViaSignedUrl } from '@/lib/documents/direct-upload'
import { sendPacedUpload, type PacedUploadOptions } from '@/lib/documents/upload-pacing'
import { shrinkImageForUpload } from '@/lib/documents/shrink-image'
import { exceedsHostedUploadLimit, exceedsInboxUploadLimit } from '@/lib/documents/upload-size'
import { SAVED_MAIL_TYPE } from '@/lib/documents/upload-types'
import { inboxPlace, readUnderlagPlace, type UnderlagPlace } from '@/lib/inkorg/underlag-place'

const INBOX_URL = '/api/extensions/ext/invoice-inbox'

/**
 * The file was already in the company's archive: the upload joined the item
 * that came in first instead of filing a new one, and this is where that
 * item stands (booked, in Dokument, or still in the inbox). PH 225.
 */
export interface UploadDuplicate {
  receivedAt: string | null
  state: 'booked' | 'arkiv' | 'inbox'
}

/**
 * `place`: where the item is now and the page that shows it there, as the
 * route answers it (lib/inkorg/underlag-place.ts): the inbox for a new file,
 * wherever the earlier item is for a file the company already had.
 */
export type UploadOutcome =
  | { ok: true; itemId: string; place: UnderlagPlace; duplicateOf?: UploadDuplicate }
  | { ok: false; reason: 'too_large'; size: number }
  /**
   * `limited`: still refused by the inbox's upload limit after waiting it out
   * (the daily limit, or the minute kept full by other uploads): the next
   * file would meet the same refusal.
   */
  | { ok: false; reason: 'failed'; message: string; limited?: boolean }

/**
 * A saved mail (.eml) sent through Ladda upp: filed as the mail it is
 * (its attachments, its body when that is the receipt), so it is counted,
 * never matched to a purchase. `nothingToFile`: the mail held nothing the
 * inbox takes, which the Inkorg says as it does for a mailed one.
 */
export type SavedMailOutcome =
  /**
   * `truncated`: parts the mail's caps left unread (too many in one mail).
   * `alreadyHad`: everything the mail held was in the company already.
   */
  | { ok: true; nothingToFile: boolean; alreadyHad: boolean; truncated: number }
  | Extract<UploadOutcome, { reason: 'failed' }>

/**
 * Leave a trace when an upload fails, as the Underlag workspace does: a
 * failed phone upload is otherwise invisible in the function logs. Sizes and
 * types only, never the file name.
 */
function reportUploadFailure(report: { status: number; size: number; type: string; reason: string }): void {
  void fetch('/api/log', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'underlag upload failed', extra: { ...report, surface: 'inkorg' } }),
  }).catch(() => {
    // Reporting the failure must never become a second failure.
  })
}

const DUPLICATE_STATES = new Set<UploadDuplicate['state']>(['booked', 'arkiv', 'inbox'])

/** The upload route's answer, as far as this door reads it. */
interface UploadAnswerData {
  inbox_item_id?: string
  skip_reason?: string | null
  duplicate_of?: { received_at?: string | null; state?: string }
  place?: unknown
}

/**
 * Where the answer says the item is. An answer without a place (a server
 * from before it carried one) reads as the earlier item's state with no
 * link, or the inbox with none for a new item: the toast then names the
 * place and offers no action it cannot keep.
 */
function placeOf(data: UploadAnswerData, itemId: string, duplicate: UploadDuplicate | undefined): UnderlagPlace {
  const read = readUnderlagPlace(data.place)
  if (read) return read
  if (duplicate?.state === 'booked') return { kind: 'booked', voucher: null, href: null }
  if (duplicate?.state === 'arkiv') return { kind: 'document', voucher: null, href: null }
  return { ...inboxPlace(itemId, { inkorgV2: false, arkivSection: false }), href: null }
}

/** The earlier copy a content duplicate joined, as the upload route names it; nothing for a new item. */
function duplicateOf(data: UploadAnswerData | undefined): { duplicateOf?: UploadDuplicate } {
  if (data?.skip_reason !== 'duplicate_content') return {}
  const state = data.duplicate_of?.state
  return {
    duplicateOf: {
      receivedAt: data.duplicate_of?.received_at ?? null,
      // A state the client does not know: the item exists, so it is at least in the inbox's records.
      state: state && DUPLICATE_STATES.has(state as UploadDuplicate['state']) ? (state as UploadDuplicate['state']) : 'inbox',
    },
  }
}

/**
 * File one document in the inbox, the way the Underlag workspace does: an
 * oversized photo is shrunk first, a file over the platform's body limit
 * goes straight to Storage through a signed URL, everything else is a
 * multipart POST /upload. Only the inbox's own ceiling refuses a file here,
 * where its size can be named. Resolves to the new inbox item.
 *
 * A refusal from the per-minute upload limit is waited out and the file sent
 * again (lib/documents/upload-pacing.ts), as the Underlag workspace does: a
 * drop of a month's receipts sent every file after the thirtieth straight
 * into the refusal (118 refused in one minute on 2026-11-14). `pacing` lets
 * the caller show the wait.
 */
export async function uploadToInbox(
  original: File,
  locale: ErrorLocale,
  pacing: PacedUploadOptions = {},
): Promise<UploadOutcome> {
  const file = exceedsHostedUploadLimit(original.size) ? await shrinkImageForUpload(original) : original
  if (exceedsInboxUploadLimit(file.size)) {
    reportUploadFailure({ status: 0, size: file.size, type: file.type || 'unknown', reason: 'over inbox ceiling' })
    return { ok: false, reason: 'too_large', size: file.size }
  }
  try {
    const res = await sendPacedUpload(() => {
      if (exceedsHostedUploadLimit(file.size)) return uploadViaSignedUrl(file)
      const body = new FormData()
      body.append('file', file)
      return fetch(`${INBOX_URL}/upload`, { method: 'POST', body })
    }, pacing)
    if (!res.ok) return await refusedUpload(res, file, locale)
    const json = (await res.json()) as { data?: UploadAnswerData }
    const itemId = json.data?.inbox_item_id
    if (!json.data || !itemId) return { ok: false, reason: 'failed', message: getErrorMessage(null, { locale }) }
    const duplicate = duplicateOf(json.data)
    return { ok: true, itemId, place: placeOf(json.data, itemId, duplicate.duplicateOf), ...duplicate }
  } catch {
    // fetch rejected before a response existed: the network, not the route.
    reportUploadFailure({ status: 0, size: file.size, type: file.type || 'unknown', reason: 'network' })
    return { ok: false, reason: 'failed', message: getErrorMessage(null, { locale }) }
  }
}

/** A refusal from the upload route, reported and worded for the person. */
async function refusedUpload(res: Response, file: File, locale: ErrorLocale): Promise<Extract<UploadOutcome, { reason: 'failed' }>> {
  notifySessionExpired(res)
  reportUploadFailure({ status: res.status, size: file.size, type: file.type || 'unknown', reason: 'route refused' })
  return {
    ok: false,
    reason: 'failed',
    message: await getResponseErrorMessage(res, undefined, locale),
    ...(res.status === 429 ? { limited: true } : {}),
  }
}

/**
 * Send a saved mail (.eml) to the inbox upload, which files it as the mail it
 * is. A mail over the platform's body limit goes straight to Storage through
 * a signed URL, as a large PDF does, declared as a saved mail so the route
 * reads it back as the mail it is instead of archiving it as one document;
 * everything else is a multipart POST /upload. The route's own limit is the
 * intake address's for a whole mail, named in its refusal.
 */
export async function uploadSavedMail(
  original: File,
  locale: ErrorLocale,
  pacing: PacedUploadOptions = {},
): Promise<SavedMailOutcome> {
  // An .eml often comes with no type, or only the generic one: both steps of the signed upload carry the declared one.
  const file = original.type === SAVED_MAIL_TYPE ? original : new File([original], original.name, { type: SAVED_MAIL_TYPE })
  try {
    const res = await sendPacedUpload(() => {
      if (exceedsHostedUploadLimit(file.size)) return uploadViaSignedUrl(file)
      const body = new FormData()
      body.append('file', file)
      return fetch(`${INBOX_URL}/upload`, { method: 'POST', body })
    }, pacing)
    if (!res.ok) return await refusedUpload(res, file, locale)
    const json = (await res.json()) as { data?: { nothing_to_file?: boolean; already_had?: boolean; truncated?: number } }
    const truncated = json.data?.truncated
    return {
      ok: true,
      nothingToFile: json.data?.nothing_to_file === true,
      alreadyHad: json.data?.already_had === true,
      truncated: typeof truncated === 'number' && truncated > 0 ? truncated : 0,
    }
  } catch {
    reportUploadFailure({ status: 0, size: file.size, type: file.type || 'unknown', reason: 'network' })
    return { ok: false, reason: 'failed', message: getErrorMessage(null, { locale }) }
  }
}

/**
 * Make an inbox item the underlag of one bank purchase: the match the
 * Underlag workspace makes after a purchase's upload, which also pins the
 * document on the transaction, so the purchase leaves Saknar underlag.
 *
 * The file was dropped without its contents in view, so the server compares
 * the document with the purchase first (check_fit) and answers
 * DOC_ROW_MISMATCH when it plainly belongs to another one (crm#1479);
 * `confirmed` is the person's "attach anyway".
 */
export function matchToPurchase(itemId: string, transactionId: string, confirmed = false): Promise<Response> {
  return fetch(`${INBOX_URL}/items/${itemId}/match-transaction`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      transaction_id: transactionId,
      check_fit: true,
      ...(confirmed ? { mismatch_reason: 'confirmed_in_app' } : {}),
    }),
  })
}

/** The refusal code a failed match answered with, or null. Reads a clone: the body stays readable. */
export async function failureCode(res: Response): Promise<string | null> {
  try {
    const body = (await res.clone().json()) as { error?: { code?: unknown } }
    return typeof body.error?.code === 'string' ? body.error.code : null
  } catch {
    // A body that is not the JSON error envelope carries no code: the caller
    // shows the generic "not linked" answer, as before this read existed.
    return null
  }
}

/**
 * Ångra for that match: release it. The pin comes off the transaction while
 * it is still this item's document, and the file stays in the inbox.
 */
export function releaseFromPurchase(itemId: string): Promise<Response> {
  return fetch(`${INBOX_URL}/items/${itemId}/unmatch-transaction`, { method: 'POST' })
}
