'use client'

import useSWR from 'swr'
import type { ExtractionView } from '@/app/api/documents/[id]/extraction/route'
import type { Payload } from '@/lib/documents/extract/fields'

/**
 * The stored record of a document (GET /api/documents/:id/extraction): its
 * fields with the page and region each was read at. Null while it loads, when
 * the document has none (the read answers null outside the record's rollout
 * or before anything read it) and when the read fails: the screens that use
 * it (where a figure stands, the checks before booking) then show nothing.
 * One read per document, shared by everything on the screen that asks.
 */
export function useDocumentRecord(documentId: string | null | undefined): Payload | null {
  const { data } = useSWR(
    documentId ? ['document-record', documentId] : null,
    async () => {
      if (!documentId) return null
      try {
        const res = await fetch(`/api/documents/${encodeURIComponent(documentId)}/extraction`)
        if (!res.ok) return null
        const body = (await res.json()) as { data?: ExtractionView | null }
        return body.data?.payload ?? null
      } catch {
        // No record to show: the marks and checks it feeds are left out, and nothing books from it.
        return null
      }
    },
    { revalidateOnFocus: false, shouldRetryOnError: false },
  )
  return data ?? null
}
