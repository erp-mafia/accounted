/**
 * How many underlag a verifikat is known to hold, or null when that is not
 * known. A list a read failed on may be short: what it did find counts, but
 * finding nothing is not "none".
 */
export function knownUnderlagCount(found: number, complete: boolean): number | null {
  return complete || found > 0 ? found : null
}

/** One linked invoice of GET /api/bookkeeping/journal-entries/:id/references; only document_id is read here. */
interface Reference {
  document_id?: string
}

/**
 * The documents a verifikat holds through the invoices it points at (a
 * supplier payment: the invoice's file), read one by one. `complete` is false
 * when the references or one of their documents could not be read: the list is
 * then short, and a short or empty one must never read as "no underlag". A
 * document that is gone (404) is no failed read.
 */
export async function readReferencedDocuments<T extends object>(
  referencesRes: Response,
  directIds: ReadonlySet<string>,
): Promise<{ documents: (T & { referenced: true })[]; complete: boolean }> {
  if (!referencesRes.ok) return { documents: [], complete: false }
  const { data } = (await referencesRes.json()) as { data?: { references?: Reference[] } | null }
  return readDocumentsOfReferences<T>(data?.references ?? [], directIds)
}

/**
 * readReferencedDocuments for references already read (the voucher's detail
 * read hands them over): `complete` then speaks for the documents only.
 */
export async function readDocumentsOfReferences<T extends object>(
  references: readonly Reference[],
  directIds: ReadonlySet<string>,
): Promise<{ documents: (T & { referenced: true })[]; complete: boolean }> {
  const ids = new Set(references.flatMap(({ document_id: id }) => (id && !directIds.has(id) ? [id] : [])))

  let complete = true
  const documents = await Promise.all(
    [...ids].map(async (id) => {
      try {
        const response = await fetch(`/api/documents/${id}`)
        if (!response.ok) {
          if (response.status !== 404) complete = false
          return null
        }
        const { data: document } = (await response.json()) as { data: T | null }
        return document && { ...document, referenced: true as const }
      } catch {
        complete = false
        return null
      }
    }),
  )
  return { documents: documents.filter((document) => document !== null), complete }
}
