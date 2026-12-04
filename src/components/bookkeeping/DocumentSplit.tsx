'use client'

import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { useTranslations } from 'next-intl'
import { useUiState } from '@/lib/hooks/use-ui-state'
import { persistUiState } from '@/lib/ui-state/client'
import {
  DOCUMENT_SPLIT_MAX,
  DOCUMENT_SPLIT_MIN,
  FORM_AUTO_WIDTH,
  measuredSplit,
  splitAtPointer,
  splitPercent,
  stepSplit,
  storedSplit,
} from '@/lib/documents/viewer/split'
import { cn } from '@/lib/utils'

/**
 * The draggable divider between the underlag and the form beside it, on the
 * screens that put the two in two columns (the booking screen, the booking
 * dialogs, the verifikat page). The share the document takes is the person's, kept in
 * ui_state.document_split for every screen, company and device.
 *
 * Until the person drags, the form takes the width its columns need
 * (FORM_AUTO_WIDTH, 560 to 680px) and the document the rest; a double click
 * on the divider goes back to that. The divider shows only from the screen's
 * two-column breakpoint up and with a mouse or a pen.
 *
 * A call site keeps its own markup:
 *   - the grid spreads `split.gridProps` and adds DOCUMENT_SPLIT_GRID for its
 *     breakpoint (it replaces the fixed grid-cols class);
 *   - the document column is `relative` and holds <DocumentSplitDivider>.
 */

const SHARE_VAR = '--document-share'
const FORM_VAR = '--form-share'

/**
 * The two columns: the automatic layout (the form at FORM_AUTO_WIDTH, the
 * document the rest), and the person's share where the divider is offered.
 */
export const DOCUMENT_SPLIT_GRID = {
  lg: 'lg:grid-cols-[minmax(0,1fr)_minmax(0,clamp(560px,45%,680px))] lg:pointer-fine:grid-cols-[minmax(0,var(--document-share))_minmax(0,var(--form-share))]',
  xl: 'xl:grid-cols-[minmax(0,1fr)_minmax(0,clamp(560px,45%,680px))] xl:pointer-fine:grid-cols-[minmax(0,var(--document-share))_minmax(0,var(--form-share))]',
  // A page, not a dialog: the width it is given, which a docked assistant
  // narrows, decides (the nearest @container), not the window's. 960px is
  // the form's 560px, the gap and a document column still worth reading.
  container:
    '@min-[960px]:grid-cols-[minmax(0,1fr)_minmax(0,clamp(560px,45%,680px))] @min-[960px]:pointer-fine:grid-cols-[minmax(0,var(--document-share))_minmax(0,var(--form-share))]',
} as const

/** The grid's columns as CSS variables: the automatic layout, or the person's share. */
function shareStyle(share: number | null): CSSProperties {
  return (
    share === null ? { [SHARE_VAR]: '1fr', [FORM_VAR]: FORM_AUTO_WIDTH } : { [SHARE_VAR]: `${share}fr`, [FORM_VAR]: `${1 - share}fr` }
  ) as CSSProperties
}

/** Where the divider shows: the grid's breakpoint, with a fine pointer. */
const DIVIDER_SHOWN = {
  lg: 'hidden lg:pointer-fine:block',
  xl: 'hidden xl:pointer-fine:block',
  container: 'hidden @min-[960px]:pointer-fine:block',
} as const

/** The divider's 8px hit area, centred in the gap after the document column. */
const DIVIDER_PLACE = {
  // gap-8: 32px, the middle 16px past the column.
  8: 'left-[calc(100%+12px)]',
  // gap-6: 24px, the middle 12px past the column.
  6: 'left-[calc(100%+8px)]',
} as const

/** A held arrow key repeats: one save after the last press. */
const SAVE_SETTLE_MS = 300

function setShareOn(grid: HTMLElement, share: number) {
  grid.style.setProperty(SHARE_VAR, `${share}fr`)
  grid.style.setProperty(FORM_VAR, `${1 - share}fr`)
}

export interface DocumentSplit {
  /** The person's share, or null for the automatic layout. */
  share: number | null
  /** Spread on the grid: the share as CSS variables, and the mark the divider finds the grid by. */
  gridProps: { style: CSSProperties; 'data-document-split': '' }
  /** The person's share, or null to go back to the automatic layout: shown at once, stored after. */
  choose: (share: number | null) => void
}

export function useDocumentSplit(): DocumentSplit {
  const { uiState, loaded, mutate } = useUiState()
  // undefined: nothing chosen on this screen yet, so the stored choice holds.
  const [chosen, setChosen] = useState<number | null | undefined>(undefined)
  const share = chosen !== undefined ? chosen : storedSplit(uiState?.document_split)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<number | null | undefined>(undefined)

  useEffect(
    () => () => {
      // Leaving the screen with a save still waiting: send it now.
      if (saveTimer.current) {
        clearTimeout(saveTimer.current)
        if (pending.current !== undefined) persistUiState({ document_split: pending.current })
      }
    },
    [],
  )

  const choose = (next: number | null) => {
    setChosen(next)
    // The shared ui_state cache takes it too, so the next screen opens at it.
    // Only once the first read has landed: written before, it would hold this
    // key alone and hide the others until the next read.
    if (loaded) void mutate((current) => (current ? { ...current, document_split: next } : current), { revalidate: false })
    pending.current = next
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null
      persistUiState({ document_split: next })
    }, SAVE_SETTLE_MS)
  }

  return {
    share,
    gridProps: {
      style: shareStyle(share),
      'data-document-split': '',
    },
    choose,
  }
}

/**
 * The divider itself: a hairline in an 8px hit area, a column-resize cursor,
 * a separator that arrow keys move when it has the focus (Home and End go to
 * the bounds), and a double click that goes back to the automatic layout.
 * While the layout is the automatic one, a drag or a key starts from where
 * the divider is on screen.
 */
export function DocumentSplitDivider({ split, from, gap }: { split: DocumentSplit; from: keyof typeof DIVIDER_SHOWN; gap: 6 | 8 }) {
  const t = useTranslations('document_viewer')
  const self = useRef<HTMLDivElement>(null)
  const drag = useRef<{ grid: HTMLElement; left: number; width: number; gap: number; share: number } | null>(null)
  const [dragging, setDragging] = useState<number | null>(null)
  // The automatic layout's share as it stands on screen, for the separator's value.
  const [measured, setMeasured] = useState<number | null>(null)
  const shown = dragging ?? split.share ?? measured

  // Where the divider is: the document column (the divider's parent) of the grid it sits in.
  const measure = (): number | null => {
    const column = self.current?.parentElement
    const grid = self.current?.closest<HTMLElement>('[data-document-split]')
    if (!column || !grid) return null
    const gap = Number.parseFloat(getComputedStyle(grid).columnGap) || 0
    return measuredSplit(column.getBoundingClientRect().width, grid.getBoundingClientRect().width, gap)
  }
  const automatic = split.share === null
  useEffect(() => {
    if (!automatic) return
    const grid = self.current?.closest<HTMLElement>('[data-document-split]')
    if (!grid) return
    const observer = new ResizeObserver(() => setMeasured(measure()))
    observer.observe(grid)
    return () => observer.disconnect()
  }, [automatic])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const grid = event.currentTarget.closest<HTMLElement>('[data-document-split]')
    if (!grid) return
    // No text selection, no native drag of what is under the pointer.
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    const rect = grid.getBoundingClientRect()
    drag.current = {
      grid,
      left: rect.left,
      width: rect.width,
      gap: Number.parseFloat(getComputedStyle(grid).columnGap) || 0,
      share: split.share ?? measure() ?? DOCUMENT_SPLIT_MIN,
    }
    setDragging(drag.current.share)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current) return
    const share = splitAtPointer(event.clientX - current.left, current.width, current.gap)
    if (share === current.share) return
    current.share = share
    // Straight onto the grid: the form beside it is not rendered again per move.
    setShareOn(current.grid, share)
    setDragging(share)
  }

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current) return
    drag.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    setDragging(null)
    if (current.share !== split.share) split.choose(current.share)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const from = split.share ?? measure()
    if (from === null) return
    const next =
      event.key === 'ArrowLeft'
        ? stepSplit(from, -1)
        : event.key === 'ArrowRight'
          ? stepSplit(from, 1)
          : event.key === 'Home'
            ? DOCUMENT_SPLIT_MIN
            : event.key === 'End'
              ? DOCUMENT_SPLIT_MAX
              : null
    if (next === null) return
    event.preventDefault()
    if (next !== split.share) split.choose(next)
  }

  return (
    <div
      ref={self}
      role="separator"
      aria-orientation="vertical"
      aria-label={t('split_label')}
      aria-valuemin={splitPercent(DOCUMENT_SPLIT_MIN)}
      aria-valuemax={splitPercent(DOCUMENT_SPLIT_MAX)}
      aria-valuenow={shown === null ? undefined : splitPercent(shown)}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() => {
        if (split.share !== null) split.choose(null)
      }}
      onKeyDown={onKeyDown}
      className={cn(
        'group absolute inset-y-0 z-10 w-2 cursor-col-resize touch-none select-none rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70',
        DIVIDER_SHOWN[from],
        DIVIDER_PLACE[gap],
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors duration-150 ease-out group-hover:bg-line-strong',
          dragging !== null ? 'bg-line-strong' : 'bg-transparent',
        )}
      />
    </div>
  )
}
