import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { SpendFile } from '@accounted/connect-contract'
import { MAX_DOCUMENT_SIZE, uploadDocument, validateDocumentMagicBytes } from '@/lib/core/documents/document-service'
import { leavesTypeOpen, receivedFileType } from '@/lib/core/documents/file-type'
import { ALLOWED_DOCUMENT_TYPES, declaredDocumentType } from '@/lib/documents/upload-types'
import { readBodyWithCap, safeFetch, type SafeFetchDeps } from '@/lib/http/safe-fetch'

/**
 * Store an expense's receipt files as documents when the expense arrives.
 *
 * Connect keeps its copy only until the expense is acknowledged (and its
 * links expire within minutes), so the files are archived here before the
 * acknowledgement, never at booking time. Each file is kept as the provider
 * delivered it (BFL 7 kap 1 § 3 st: in the condition it had when it reached
 * the company), checked against the sha256 Connect stated. The documents are
 * not linked to anything yet; booking links them to the verifikat.
 *
 * A file this ledger can never store (a type it does not accept, content
 * that cannot be read, more than 10 MB) is a permanent failure:
 * the expense is rejected so the person attaches a usable file at the
 * provider. A download or a store that fails is transient: the expense is
 * left unanswered and the next run tries again with a fresh link.
 */

export type SpendReceiptOutcome =
  | { ok: true; documentIds: string[] }
  | {
      ok: false
      permanent: boolean
      reason: 'type_not_accepted' | 'unreadable' | 'too_large' | 'download_failed' | 'checksum_mismatch' | 'store_failed'
      fileName: string
      /** The files stored before this one failed, so the caller can keep them with the expense. */
      documentIds: string[]
    }

const EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
}

/**
 * One receipt download, body included. safeFetch leaves the timeout to the
 * caller; without one a stalled download would hold the run, and its lease,
 * until the function is stopped.
 */
export const RECEIPT_DOWNLOAD_TIMEOUT_MS = 30_000

const isAccepted = (type: string) => ALLOWED_DOCUMENT_TYPES.includes(type)

function fileName(file: SpendFile, index: number): string {
  if (file.name) return file.name
  return `kvitto-${index + 1}.${EXTENSIONS[file.contentType] ?? 'bin'}`
}

export async function storeSpendReceipts(
  admin: SupabaseClient,
  args: { companyId: string; userId: string; itemId: string; files: SpendFile[] },
  deps: SafeFetchDeps = {},
): Promise<SpendReceiptOutcome> {
  const documentIds: string[] = []
  for (const [index, file] of args.files.entries()) {
    const name = fileName(file, index)
    const called = declaredDocumentType({ name: file.name, type: file.contentType })
    if (!isAccepted(called) && !leavesTypeOpen(called)) {
      return { ok: false, permanent: true, reason: 'type_not_accepted', fileName: name, documentIds }
    }
    if (file.size > MAX_DOCUMENT_SIZE) return { ok: false, permanent: true, reason: 'too_large', fileName: name, documentIds }

    let bytes: Buffer | null
    try {
      const response = await safeFetch(
        file.downloadUrl,
        { method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(RECEIPT_DOWNLOAD_TIMEOUT_MS) },
        {},
        deps,
      )
      if (!response.ok) return { ok: false, permanent: false, reason: 'download_failed', fileName: name, documentIds }
      bytes = await readBodyWithCap(response, MAX_DOCUMENT_SIZE)
    } catch {
      return { ok: false, permanent: false, reason: 'download_failed', fileName: name, documentIds }
    }
    if (!bytes) return { ok: false, permanent: true, reason: 'too_large', fileName: name, documentIds }
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
      return { ok: false, permanent: false, reason: 'checksum_mismatch', fileName: name, documentIds }
    }
    const buffer = new Uint8Array(bytes).buffer as ArrayBuffer
    const type = receivedFileType(buffer, called)
    if (!isAccepted(type)) return { ok: false, permanent: true, reason: 'type_not_accepted', fileName: name, documentIds }
    // The store refuses content that is no PDF, no picture and not what its type says; that file never becomes storable.
    if (validateDocumentMagicBytes(buffer, type)) return { ok: false, permanent: true, reason: 'unreadable', fileName: name, documentIds }

    try {
      const document = await uploadDocument(
        admin,
        args.userId,
        args.companyId,
        { name: fileName({ ...file, contentType: type }, index), buffer, type },
        // The provider already coded the expense: no AI reading per receipt.
        { upload_source: 'api', idempotency_key: `spend:${args.itemId}:${file.fileRef}`, extractionOwner: 'none' },
      )
      documentIds.push(document.id)
    } catch {
      // Storage or the database stumbled: the next run tries again, within Connect's acknowledgement deadline.
      return { ok: false, permanent: false, reason: 'store_failed', fileName: name, documentIds }
    }
  }
  return { ok: true, documentIds }
}

/** The Swedish reason a permanent receipt failure sends back to the provider. */
export function receiptRejectionSv(outcome: Extract<SpendReceiptOutcome, { ok: false }>): string {
  const why =
    outcome.reason === 'too_large'
      ? 'filen är större än 10 MB'
      : outcome.reason === 'type_not_accepted'
        ? 'filtypen tas inte emot'
        : 'filen gick inte att läsa'
  return `Kvittot ${outcome.fileName} kan inte sparas i Accounted (${why}). Ladda upp en PDF eller en bild under 10 MB och exportera igen.`
}
