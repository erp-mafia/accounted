'use client'

import useSWR from 'swr'
import type { DocumentReadingFiguresView } from '@/app/api/documents/[id]/reading/route'
import type { ExtractionView } from '@/app/api/documents/[id]/extraction/route'
import type { Payload } from '@/lib/documents/extract/fields'

/** One best-effort read of a document route's data: null on a failed read or refusal, which the callers show as nothing. */
async function readData<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url)
    if (!res.ok) return null
    const body = (await res.json()) as { data?: T | null }
    return body.data ?? null
  } catch {
    // Nothing to show: the marks and checks it feeds are left out, and nothing books from it.
    return null
  }
}

const READ_OPTIONS = { revalidateOnFocus: false, shouldRetryOnError: false } as const

/**
 * The stored record of a document (GET /api/documents/:id/extraction): its
 * fields with the page and region each was read at. Null while it loads, when
 * the document has none (the read answers null outside the record's rollout
 * or before anything read it) and when the read fails: the marks on the
 * document it feeds are then left out. One read per document, shared by
 * everything on the screen that asks.
 */
export function useDocumentRecord(documentId: string | null | undefined): Payload | null {
  const { data } = useSWR(
    documentId ? ['document-record', documentId] : null,
    async () => (documentId ? ((await readData<ExtractionView>(`/api/documents/${encodeURIComponent(documentId)}/extraction`))?.payload ?? null) : null),
    READ_OPTIONS,
  )
  return data ?? null
}

/**
 * What the document's one reading says for the checks before booking (GET
 * /api/documents/:id/reading): every company has it. Null while it loads and
 * when the read fails.
 */
export function useDocumentReadingFigures(documentId: string | null | undefined): DocumentReadingFiguresView | null {
  const { data } = useSWR(
    documentId ? ['document-reading-figures', documentId] : null,
    async () => (documentId ? readData<DocumentReadingFiguresView>(`/api/documents/${encodeURIComponent(documentId)}/reading`) : null),
    READ_OPTIONS,
  )
  return data ?? null
}
