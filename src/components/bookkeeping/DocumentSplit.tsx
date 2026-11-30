'use client'

import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { useTranslations } from 'next-intl'
import { useUiState } from '@/lib/hooks/use-ui-state'
import { persistUiState } from '@/lib/ui-state/client'
import {
  DOCUMENT_SPLIT_DEFAULT,
  DOCUMENT_SPLIT_MAX,
  DOCUMENT_SPLIT_MIN,
  splitAtPointer,
  splitPercent,
  stepSplit,
  storedSplit,
} from '@/lib/documents/viewer/split'
import { cn } from '@/lib/utils'

/**
 * The draggable divider between the underlag and the form beside it, on the
 * screens that put the two in two columns (the booking screen, the booking
 * dialogs). The share the document takes is the person's, kept in
 * ui_state.document_split for every screen, company and device.
 *
 * Only from the screen's two-column breakpoint up and with a mouse or a pen:
 * below that, or on a touch screen, the columns are the fixed 2 : 3 they
 * always were and there is no divider.
 *
 * A call site keeps its own markup:
 *   - the grid spreads `split.gridProps` and adds DOCUMENT_SPLIT_GRID for its
 *     breakpoint (it replaces the fixed grid-cols class);
 *   - the document column is `relative` and holds <DocumentSplitDivider>.
 */

/** The two columns: 2 : 3, and the person's share where the divider is offered. */
export const DOCUMENT_SPLIT_GRID = {
  lg: 'lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:pointer-fine:grid-cols-[minmax(0,var(--document-share))_minmax(0,var(--form-share))]',
  xl: 'xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] xl:pointer-fine:grid-cols-[minmax(0,var(--document-share))_minmax(0,var(--form-share))]',
} as const

/** Where the divider shows: the grid's breakpoint, with a fine pointer. */
const DIVIDER_SHOWN = {
  lg: 'hidden lg:pointer-fine:block',
  xl: 'hidden xl:pointer-fine:block',
} as const

/** The divider's 8px hit area, centred in the gap after the document column. */
const DIVIDER_PLACE = {
  // gap-8: 32px, the middle 16px past the column.
  8: 'left-[calc(100%+12px)]',
  // gap-6: 24px, the middle 12px past the column.
  6: 'left-[calc(100%+8px)]',
} as const

const SHARE_VAR = '--document-share'
const FORM_VAR = '--form-share'
/** A held arrow key repeats: one save after the last press. */
const SAVE_SETTLE_MS = 300

function setShareOn(grid: HTMLElement, share: number) {
  grid.style.setProperty(SHARE_VAR, `${share}fr`)
  grid.style.setProperty(FORM_VAR, `${1 - share}fr`)
}

export interface DocumentSplit {
  share: number
  /** Spread on the grid: the share as CSS variables, and the mark the divider finds the grid by. */
  gridProps: { style: CSSProperties; 'data-document-split': '' }
  /** The person's share: shown at once, stored after. */
  choose: (share: number) => void
}

export function useDocumentSplit(): DocumentSplit {
  const { uiState, loaded, mutate } = useUiState()
  const [chosen, setChosen] = useState<number | null>(null)
  const share = chosen ?? storedSplit(uiState?.document_split) ?? DOCUMENT_SPLIT_DEFAULT
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<number | null>(null)

  useEffect(
    () => () => {
      // Leaving the screen with a save still waiting: send it now.
      if (saveTimer.current) {
        clearTimeout(saveTimer.current)
        if (pending.current != null) persistUiState({ document_split: pending.current })
      }
    },
    [],
  )

  const choose = (next: number) => {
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
      style: { [SHARE_VAR]: `${share}fr`, [FORM_VAR]: `${1 - share}fr` } as CSSProperties,
      'data-document-split': '',
    },
    choose,
  }
}

/**
 * The divider itself: a hairline in an 8px hit area, a column-resize cursor,
 * a separator that arrow keys move when it has the focus (Home and End go to
 * the bounds), and a double click that goes back to 2 : 3.
 */
export function DocumentSplitDivider({ split, from, gap }: { split: DocumentSplit; from: 'lg' | 'xl'; gap: 6 | 8 }) {
  const t = useTranslations('document_viewer')
  const drag = useRef<{ grid: HTMLElement; left: number; width: number; gap: number; share: number } | null>(null)
  const [dragging, setDragging] = useState<number | null>(null)
  const shown = dragging ?? split.share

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
      share: split.share,
    }
    setDragging(split.share)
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
    const next =
      event.key === 'ArrowLeft'
        ? stepSplit(split.share, -1)
        : event.key === 'ArrowRight'
          ? stepSplit(split.share, 1)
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
      role="separator"
      aria-orientation="vertical"
      aria-label={t('split_label')}
      aria-valuemin={splitPercent(DOCUMENT_SPLIT_MIN)}
      aria-valuemax={splitPercent(DOCUMENT_SPLIT_MAX)}
      aria-valuenow={splitPercent(shown)}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() => {
        if (split.share !== DOCUMENT_SPLIT_DEFAULT) split.choose(DOCUMENT_SPLIT_DEFAULT)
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
