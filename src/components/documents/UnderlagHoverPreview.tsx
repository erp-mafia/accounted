'use client'

// An underlag's first page under the pointer: hovering a list row's link to
// it for a moment opens a small card with the document on white paper, so
// a row can be checked against its invoice without opening it. Fine pointers
// from md up only: a touch screen opens the row instead, and keyboard focus
// moving down a list opens nothing (the row's own page has the document).

import { useSyncExternalStore, type ReactElement } from 'react'
import dynamic from 'next/dynamic'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/info-tooltip'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'

// The first page is drawn by its own module, loaded when a card first opens:
// a list page does not carry the PDF drawing for a preview nobody asked for.
const UnderlagFirstPage = dynamic(() => import('./UnderlagFirstPage'), {
  ssr: false,
  loading: () => (
    <LateReveal>
      <Skeleton className="aspect-[210/297] w-full" />
    </LateReveal>
  ),
})

/** How long the pointer rests on the trigger before the card opens. */
const OPEN_DELAY_MS = 350
/** A mouse or trackpad on a screen wide enough for the card beside the list. */
const FINE_POINTER_QUERY = '(min-width: 768px) and (hover: hover) and (pointer: fine)'

function subscribeFinePointer(onChange: () => void): () => void {
  const query = window.matchMedia(FINE_POINTER_QUERY)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

/** False on the server and during hydration, so the first client render matches the server's. */
function useFinePointer(): boolean {
  return useSyncExternalStore(
    subscribeFinePointer,
    () => window.matchMedia(FINE_POINTER_QUERY).matches,
    () => false,
  )
}

/**
 * Wraps one element that takes a ref (a span around a row's link, a link, a
 * button) and opens the card after OPEN_DELAY_MS of hover. The document is
 * read only once the card opens, and again at each opening.
 */
export function UnderlagHoverPreview({
  documentId,
  label,
  children,
}: {
  /** The stored document (document_attachments.id), shown through /api/documents/:id/inline. */
  documentId: string
  /** What the document is, for the card's line and the screen reader ("Leverantör 12345"). */
  label: string
  children: ReactElement
}) {
  const finePointer = useFinePointer()
  if (!finePointer) return children
  return (
    <Tooltip delayDuration={OPEN_DELAY_MS}>
      {/* A default-prevented focus is one Radix does not open on: only the pointer opens the card. */}
      <TooltipTrigger asChild onFocus={(event) => event.preventDefault()}>
        {children}
      </TooltipTrigger>
      {/* aria-label: Radix copies the content for screen readers unless it has
          a label, and the copy would read the document a second time.
          data-ph-mask: the document is the company's data. A click on the card
          is no click on the row behind it, which opens the record. */}
      <TooltipContent
        side="bottom"
        align="start"
        sideOffset={6}
        collisionPadding={16}
        aria-label={label}
        data-ph-mask=""
        className="w-64 space-y-2 p-2"
        onClick={(event) => event.stopPropagation()}
      >
        <p className="truncate px-1 text-xs text-muted-foreground">{label}</p>
        <UnderlagFirstPage documentId={documentId} label={label} />
      </TooltipContent>
    </Tooltip>
  )
}
