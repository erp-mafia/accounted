'use client'

import { useEffect, useRef, type MutableRefObject } from 'react'
import type { NextStepList, NextStepPlace, NextStepRow } from '@/lib/worklist/next-step-list'
import { closedOutcome, listShape, rowKind, secondsBetween, type OpenedRow, type RowOpenedVia } from '@/lib/worklist/inkorg-events'
import { trackInkorg } from './track'

interface InkorgTrackingInput {
  list: NextStepList
  byKey: ReadonlyMap<string, NextStepRow>
  openKey: string | null
  shown: NextStepPlace | null
  loading: boolean
  failed: boolean
  proposalCount: number
  /** What the address asked for when the page opened: a row, a group, or the list. */
  entered: 'row' | 'place' | 'list'
  /** How the next row opens, set by the page just before it changes the open row; back to 'list' once used. */
  viaRef: MutableRefObject<RowOpenedVia>
}

/**
 * The Inkorg's events about the list and its rows (lib/worklist/inkorg-events.ts):
 * the list once it has loaded, and each row as it opens and as it closes. A
 * row's close is judged from the list as it stands when the next one opens or
 * the person goes back, so a decision that takes the row off the list reads
 * as decided.
 */
export function useInkorgTracking({ list, byKey, openKey, shown, loading, failed, proposalCount, entered, viaRef }: InkorgTrackingInput): void {
  // When the page started waiting for its list.
  const startedAt = useRef<number | null>(null)
  useEffect(() => {
    startedAt.current = performance.now()
  }, [])

  const viewed = useRef(false)
  useEffect(() => {
    if (viewed.current || loading) return
    viewed.current = true
    const loadMs = startedAt.current === null ? null : Math.round(performance.now() - startedAt.current)
    trackInkorg(
      'inkorg_viewed',
      failed ? { failed: true, load_ms: loadMs } : { failed: false, load_ms: loadMs, entered, place: shown, ...listShape(list, proposalCount) },
    )
  }, [loading, failed, entered, shown, list, proposalCount])

  const opened = useRef<OpenedRow | null>(null)
  useEffect(() => {
    const was = opened.current
    if (was && was.key === openKey) return
    const now = performance.now()
    if (was) {
      trackInkorg('inkorg_row_closed', {
        place: was.place,
        kind: was.kind,
        outcome: closedOutcome(was, list),
        seconds: secondsBetween(was.at, now),
      })
    }
    const row = openKey ? byKey.get(openKey) : undefined
    opened.current = row && openKey ? { key: openKey, place: row.place, kind: rowKind(row), at: now } : null
    if (row) {
      trackInkorg('inkorg_row_opened', { place: row.place, kind: rowKind(row), via: viaRef.current })
      viaRef.current = 'list'
    }
  }, [openKey, byKey, list, viaRef])
}
