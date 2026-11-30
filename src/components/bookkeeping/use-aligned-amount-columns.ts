'use client'

import { useLayoutEffect, useState, type RefObject } from 'react'
import type { AmountColumnWidths } from './VoucherLinesTable'

// A list cell pads 8px on each side (TD_CLASS px-2); a voucher line's amount
// cell pads 16px on its right only (VTD_CLASS pr-4). For their numbers to end
// on one edge, Debet's cell ends 8px right of Belopp's.
const LIST_CELL_PAD_X = 8
const LINE_CELL_PAD_RIGHT = 16
// Below sm the list hides the who column and folds the row's actions away:
// no column after Belopp to put Kredit under and no width to spare, so the
// lines size themselves there.
const ALIGN_QUERY = '(min-width: 640px)'

interface Edges {
  left: number
  right: number
}

/**
 * The Debet and Kredit widths that line a foldout's voucher lines up with
 * the list row above them: Debet's numbers end where the row's Belopp ends,
 * over Belopp's width, and Kredit takes the room from there to the foldout's
 * right edge (the columns after Belopp). Null when the foldout does not
 * reach past both edges: the lines then size themselves.
 */
export function alignedAmountColumnWidths(amountCell: Edges, foldout: Edges): AmountColumnWidths | null {
  const debitRight = amountCell.right - LIST_CELL_PAD_X + LINE_CELL_PAD_RIGHT
  const debit = amountCell.right - amountCell.left
  const credit = foldout.right - debitRight
  if (debit <= 0 || credit <= 0 || debitRight - debit < foldout.left) return null
  return { debit, credit }
}

/** Equal to within half a pixel: a subpixel shift is no reason to lay the lines out again. */
function sameWidths(a: AmountColumnWidths | null, b: AmountColumnWidths | null): boolean {
  if (!a || !b) return a === b
  return Math.abs(a.debit - b.debit) < 0.5 && Math.abs(a.credit - b.credit) < 0.5
}

/**
 * Measures the expanded row's Belopp cell and the foldout under it, and
 * answers the widths that put the voucher lines' Debet and Kredit under the
 * list's columns (alignedAmountColumnWidths). It measures again whenever a
 * cell of that row or the foldout changes size: another row's actions
 * widening a column moves Belopp, so every cell of the row is watched.
 * `openKey` names what is open (null: nothing); `revision` is anything that
 * can put a new row element on screen (the rows themselves).
 */
export function useAlignedAmountColumns(
  amountCellRef: RefObject<HTMLTableCellElement | null>,
  foldoutRef: RefObject<HTMLElement | null>,
  openKey: string | null,
  revision?: unknown,
): AmountColumnWidths | null {
  const [measured, setMeasured] = useState<{ key: string; widths: AmountColumnWidths | null } | null>(null)

  useLayoutEffect(() => {
    const amountCell = amountCellRef.current
    const foldout = foldoutRef.current
    const row = amountCell?.closest('tr')
    if (!openKey || !amountCell || !foldout || !row || typeof ResizeObserver === 'undefined') return
    // The first callback comes right after observe(), so this also measures
    // the foldout as it opens.
    const observer = new ResizeObserver(() => {
      const widths = window.matchMedia(ALIGN_QUERY).matches
        ? alignedAmountColumnWidths(amountCell.getBoundingClientRect(), foldout.getBoundingClientRect())
        : null
      setMeasured((prev) =>
        prev && prev.key === openKey && sameWidths(prev.widths, widths) ? prev : { key: openKey, widths },
      )
    })
    for (const cell of Array.from(row.cells)) observer.observe(cell)
    observer.observe(foldout)
    return () => observer.disconnect()
  }, [amountCellRef, foldoutRef, openKey, revision])

  return measured && measured.key === openKey ? measured.widths : null
}
