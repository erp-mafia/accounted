import type { UnderlagPlace } from './underlag-place'

/**
 * The one toast an upload to the inbox answers with, whatever came of the
 * files (Ladda upp, a drop on the Inkorg, the shell's upload). Pure: the
 * hook words it (components/inkorg/UploadButton.tsx).
 *
 * A file that came in is named ("kvitto.pdf", or "3 filer") with where it
 * is: the Inkorg, read there. A file the company already had says when the
 * earlier copy came in and where it is now: on its verifikat, in the Inkorg
 * or in Dokument (lib/inkorg/underlag-place.ts). Several files make one
 * toast with the counts, its action opening the first one. New files come
 * first: that is what happened, and the ones already there are counted
 * beside them. A file that did not come in is the caller's own toast.
 */
export interface UploadedFile {
  name: string
  /** Where the file is now: the new item, or the earlier one it joined. */
  place: UnderlagPlace
  /** Set when the company already had the file: it joined the earlier item. */
  alreadyHad?: { receivedAt: string | null }
}

export type UploadAnswer =
  | {
      kind: 'uploaded'
      count: number
      /** The file's name when it is one. */
      name: string | null
      /** How many of the files the company already had. */
      alreadyHad: number
      /** Where "Visa" opens: the first new file. */
      href: string | null
    }
  | {
      kind: 'already_had'
      count: number
      /** The first file, which the sentence names and "Öppna" opens. */
      name: string
      receivedAt: string | null
      place: UnderlagPlace
      href: string | null
    }

/** A file the company had, or one the upload filed straight onto a verifikat: either way it was in already. */
function wasThere(file: UploadedFile): boolean {
  return !!file.alreadyHad || file.place.kind !== 'inbox'
}

export function uploadAnswer(files: readonly UploadedFile[]): UploadAnswer | null {
  const fresh = files.filter((file) => !wasThere(file))
  const had = files.filter(wasThere)
  if (fresh.length > 0) {
    return {
      kind: 'uploaded',
      count: fresh.length,
      name: fresh.length === 1 ? fresh[0].name : null,
      alreadyHad: had.length,
      href: fresh[0].place.href,
    }
  }
  const first = had[0]
  if (!first) return null
  return {
    kind: 'already_had',
    count: had.length,
    name: first.name,
    receivedAt: first.alreadyHad?.receivedAt ?? null,
    place: first.place,
    href: first.place.href,
  }
}
