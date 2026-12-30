import { withContentType } from './picked-file'

interface SignedUploadReservation {
  upload_id: string
  upload_url: string
  expires_at: string
}

/**
 * Storage answered the PUT with a failure. Wrapped in the standard envelope
 * so getResponseErrorMessage() reads it like any route failure. Never a
 * session-expiry false positive: notifySessionExpired keys on a header only
 * the app's own 401 carries.
 */
function storageRejectedResponse(status: number): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 'INBOX_UPLOAD_STORAGE_REJECTED',
        message: `Lagringstjänsten tog inte emot filen (HTTP ${status}). Försök igen.`,
        message_en: `The storage service did not accept the file (HTTP ${status}). Try again.`,
      },
    }),
    { status, headers: { 'content-type': 'application/json' } },
  )
}

/**
 * Steps 1 and 2 of a direct upload (direct-upload.ts): reserve at `createUrl`
 * and PUT the bytes to the signed URL. The file is called what its content
 * shows, since step 1 is asked before the server has any bytes. Resolves to
 * the upload id and the file as it was called, or to the Response that ended
 * the sequence.
 */
export async function stageInStorage(
  createUrl: string,
  picked: File,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; uploadId: string; file: File } | { ok: false; response: Response }> {
  const file = await withContentType(picked)
  const createRes = await fetchImpl(createUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      file_name: file.name,
      mime_type: file.type,
      size_bytes: file.size,
    }),
  })
  if (!createRes.ok) return { ok: false, response: createRes }

  const created = (await createRes.json()) as { data?: Partial<SignedUploadReservation> }
  const reservation = created.data
  if (!reservation?.upload_id || !reservation.upload_url) {
    throw new Error('Signed upload reservation is missing upload_id or upload_url')
  }

  const put = await fetchImpl(reservation.upload_url, {
    method: 'PUT',
    headers: { 'content-type': file.type || 'application/octet-stream', 'x-upsert': 'false' },
    body: file,
  })
  if (!put.ok) return { ok: false, response: storageRejectedResponse(put.status) }
  return { ok: true, uploadId: reservation.upload_id, file }
}
