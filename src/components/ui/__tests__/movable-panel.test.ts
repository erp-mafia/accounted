import { describe, expect, it } from 'vitest'
import { clampOffset, offsetAfterResize, offsetOver } from '../movable-panel'

/**
 * A customer asked to move "Ny leverantör" off the invoice it is typed from:
 * the card opened in the middle of the window, over the invoice beside the
 * form. The panel now opens over the form and moves by its header, and in
 * both it stays inside the window with 8 px to spare.
 */
describe('clampOffset', () => {
  // A 440 px panel whose left edge sits at 780 in a 2000 px window.
  it('moves freely inside the window', () => {
    expect(clampOffset(300, 780, 440, 2000)).toBe(300)
    expect(clampOffset(-500, 780, 440, 2000)).toBe(-500)
  })

  it('stops 8 px from the right edge', () => {
    // 2000 - 8 - 440 - 780 = 772
    expect(clampOffset(900, 780, 440, 2000)).toBe(772)
  })

  it('stops 8 px from the left edge', () => {
    // 8 - 780 = -772
    expect(clampOffset(-900, 780, 440, 2000)).toBe(-772)
  })

  it('keeps the leading edge in sight when the panel is bigger than the window', () => {
    // A 700 px tall panel at top 72 in a 600 px window: its top stays at 8.
    expect(clampOffset(200, 72, 700, 600)).toBe(-64)
    expect(clampOffset(-200, 72, 700, 600)).toBe(-64)
  })
})

describe('offsetOver', () => {
  it('centres the panel over the form beside an invoice', () => {
    // The registration dialog with an invoice: the form is its right 672 px,
    // from 1300 to 1972. The 440 px panel opens centred at 1000.
    expect(offsetOver(780, 440, 1300, 672, 2000)).toBe(636)
  })

  it('leaves a panel already centred over the form where it is', () => {
    // Without an invoice the form is the dialog, centred with the panel.
    expect(offsetOver(780, 440, 664, 672, 2000)).toBe(0)
  })

  it('does not push the panel out of the window', () => {
    expect(offsetOver(780, 440, 1900, 400, 2000)).toBe(772)
  })
})

describe('offsetAfterResize', () => {
  // A 440 x 527 panel dragged into the bottom right corner of a 1600 x 1000
  // window: opened at left 580, top 72, moved by (572, 393).
  const moved = { x: 572, y: 393 }

  it('holds a moved panel inside a window that shrinks', () => {
    // At 1100 x 800 the dialog opens at left 330, so the panel sits at 902.
    const rect = { left: 902, top: 465, width: 440, height: 527 }
    // Right edge 330 + 322 + 440 = 1092, bottom 72 + 193 + 527 = 792: 8 px inside.
    expect(offsetAfterResize(moved, rect, { width: 1100, height: 800 }, true)).toEqual({ x: 322, y: 193 })
  })

  it('leaves a panel that still fits where it is', () => {
    // Moved by (-250, 120); the window grows to 1800 x 1000, the dialog opens at 680.
    const rect = { left: 430, top: 192, width: 440, height: 527 }
    expect(offsetAfterResize({ x: -250, y: 120 }, rect, { width: 1800, height: 1000 }, true)).toEqual({ x: -250, y: 120 })
  })

  it('puts the panel back where the dialog opens below sm, where it cannot be moved back', () => {
    const rect = { left: 580, top: 465, width: 484, height: 527 }
    expect(offsetAfterResize(moved, rect, { width: 500, height: 800 }, false)).toEqual({ x: 0, y: 0 })
  })
})
