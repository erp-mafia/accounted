import type { DocumentPlaceView } from '@/app/api/documents/[id]/place/route'
import { uploadToArchive, type ArchiveUploadResult } from '@/lib/documents/archive-upload'
import { readUnderlagPlace, type UnderlagPlace } from '@/lib/inkorg/underlag-place'

/**
 * The run behind Arkiv's drop zone (UploadDrop), without React: each file is
 * sent in turn, and every stored file has its pipeline advanced, a file the
 * company already had included (its reading may have stopped half-way the
 * first time). For a file it already had, where the earlier copy is now is
 * read beside that, never in the way: the next file is sent at once, and an
 * answer that does not come within ARCHIVED_PLACE_WAIT_MS is no answer, so
 * the row keeps the words it had.
 */
export interface ArchivedPlace {
  /** When the earlier copy came in. */
  receivedAt: string
  place: UnderlagPlace
}

/** How long a row waits for where a file the company already had is, before it says nothing more. */
export const ARCHIVED_PLACE_WAIT_MS = 4000

/**
 * Where the company's document is now (GET /api/documents/[id]/place), or
 * null when that cannot be read in time: refused, offline or too slow.
 */
export async function readArchivedPlace(
  documentId: string,
  { fetchImpl = fetch, waitMs = ARCHIVED_PLACE_WAIT_MS }: { fetchImpl?: typeof fetch; waitMs?: number } = {},
): Promise<ArchivedPlace | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), waitMs)
  try {
    const res = await fetchImpl(`/api/documents/${documentId}/place`, { signal: controller.signal })
    if (!res.ok) return null
    const { data } = (await res.json()) as { data?: DocumentPlaceView }
    const place = readUnderlagPlace(data?.place)
    return data && place ? { receivedAt: data.created_at, place } : null
  } catch {
    // Aborted, offline or not JSON: the row keeps its own words and the pipeline line.
    return null
  } finally {
    clearTimeout(timer)
  }
}

export interface ArchiveUploadSteps<Key> {
  /** A row for the file, before it is sent. */
  started: (file: File) => Key
  /** The file did not go in. */
  failed: (key: Key) => void
  /** The file is in the archive: a new document, or the one it already had (deduplicated). */
  stored: (key: Key, documentId: string, deduplicated: boolean) => void
  /** Advance the document's pipeline and follow it until it lands. Not awaited: the next file goes at once. */
  track: (key: Key, documentId: string) => void
  /** Where a file the company already had is now, when that came in time. */
  placed: (key: Key, already: ArchivedPlace) => void
  upload?: (file: File) => Promise<ArchiveUploadResult>
  readPlace?: (documentId: string) => Promise<ArchivedPlace | null>
}

/** Sends the files one at a time; resolves when the last one is sent, not when their readings land. */
export async function sendToArchive<Key>(files: readonly File[], steps: ArchiveUploadSteps<Key>): Promise<void> {
  const upload = steps.upload ?? uploadToArchive
  const readPlace = steps.readPlace ?? readArchivedPlace
  for (const file of files) {
    const key = steps.started(file)
    const result = await upload(file)
    if (!result.ok) {
      steps.failed(key)
      continue
    }
    steps.stored(key, result.documentId, result.deduplicated)
    steps.track(key, result.documentId)
    if (result.deduplicated) {
      void readPlace(result.documentId).then((already) => {
        if (already) steps.placed(key, already)
      })
    }
  }
}
