import { describe, expect, it } from 'vitest'
import {
  MAX_CANVAS_PIXELS,
  MAX_CANVAS_PIXEL_RATIO,
  canvasPixelRatio,
  drawScale,
  pageTops,
  pagesNear,
  regionOnTurnedPage,
  turnedSize,
} from '../geometry'

// An A4 page in PDF points.
const A4 = { width: 595, height: 842 }

describe('turnedSize', () => {
  it('swaps width and height on a quarter turn only', () => {
    expect(turnedSize(A4, 0)).toEqual(A4)
    expect(turnedSize(A4, 180)).toEqual(A4)
    expect(turnedSize(A4, 90)).toEqual({ width: 842, height: 595 })
    expect(turnedSize(A4, 270)).toEqual({ width: 842, height: 595 })
  })
})

describe('drawScale', () => {
  it('fits the page to the width, times the zoom', () => {
    expect(drawScale(A4, { width: 595, height: 400 }, 'width', 1, 0)).toBe(1)
    expect(drawScale(A4, { width: 595, height: 400 }, 'width', 2, 0)).toBe(2)
  })

  it('fits a turned page by its turned width', () => {
    expect(drawScale(A4, { width: 842, height: 400 }, 'width', 1, 90)).toBe(1)
  })

  it('fits the whole page inside the area', () => {
    expect(drawScale(A4, { width: 1190, height: 421 }, 'page', 1, 0)).toBe(0.5)
  })

  it('draws nothing for an area or page without size', () => {
    expect(drawScale(A4, { width: 0, height: 0 }, 'width', 1, 0)).toBe(0)
    expect(drawScale({ width: 0, height: 842 }, { width: 500, height: 500 }, 'width', 1, 0)).toBe(0)
  })
})

describe('canvasPixelRatio', () => {
  it('follows the screen up to the cap', () => {
    expect(canvasPixelRatio(600, 800, 1)).toBe(1)
    expect(canvasPixelRatio(600, 800, 2)).toBe(2)
    expect(canvasPixelRatio(600, 800, 3)).toBe(MAX_CANVAS_PIXEL_RATIO)
  })

  it('lowers the ratio so a zoomed-in page stays within the canvas budget', () => {
    const ratio = canvasPixelRatio(1800, 2550, 2)
    expect(ratio).toBeLessThan(2)
    expect(1800 * ratio * 2550 * ratio).toBeLessThanOrEqual(MAX_CANVAS_PIXELS + 1)
  })

  it('treats an unknown screen ratio as 1', () => {
    expect(canvasPixelRatio(600, 800, 0)).toBe(1)
  })
})

describe('regionOnTurnedPage', () => {
  // A box 100 points wide and 20 high, 50 from the left and 700 from the top.
  const box = { x0: 52, y0: 702, x1: 148, y1: 718 }
  // With the 2-point padding: x 50..150, y 700..720.

  it('places a region on an upright page', () => {
    const region = regionOnTurnedPage(box, A4, 0)!
    expect(region.left).toBeCloseTo(50 / 595)
    expect(region.top).toBeCloseTo(700 / 842)
    expect(region.width).toBeCloseTo(100 / 595)
    expect(region.height).toBeCloseTo(20 / 842)
  })

  it('moves a region near the bottom-left to the top-left on a quarter turn clockwise', () => {
    const region = regionOnTurnedPage(box, A4, 90)!
    // The turned page is 842 wide and 595 high; the left edge became the top.
    expect(region.left).toBeCloseTo((842 - 720) / 842)
    expect(region.top).toBeCloseTo(50 / 595)
    expect(region.width).toBeCloseTo(20 / 842)
    expect(region.height).toBeCloseTo(100 / 595)
  })

  it('mirrors a region on a half turn', () => {
    const region = regionOnTurnedPage(box, A4, 180)!
    expect(region.left).toBeCloseTo((595 - 150) / 595)
    expect(region.top).toBeCloseTo((842 - 720) / 842)
    expect(region.width).toBeCloseTo(100 / 595)
    expect(region.height).toBeCloseTo(20 / 842)
  })

  it('moves a region near the bottom-left to the bottom-right on three quarter turns', () => {
    const region = regionOnTurnedPage(box, A4, 270)!
    expect(region.left).toBeCloseTo(700 / 842)
    expect(region.top).toBeCloseTo((595 - 150) / 595)
    expect(region.width).toBeCloseTo(20 / 842)
    expect(region.height).toBeCloseTo(100 / 595)
  })

  it('keeps the padded region inside the page', () => {
    const region = regionOnTurnedPage({ x0: 0, y0: 0, x1: 10, y1: 10 }, A4, 0)!
    expect(region.left).toBe(0)
    expect(region.top).toBe(0)
  })

  it('has no region for a page without size or a box outside it', () => {
    expect(regionOnTurnedPage(box, { width: 0, height: 842 }, 0)).toBeNull()
    expect(regionOnTurnedPage({ x0: 700, y0: 900, x1: 800, y1: 950 }, A4, 0)).toBeNull()
  })
})

describe('pageTops', () => {
  it('stacks the pages with the gap between them', () => {
    expect(pageTops([800, 800, 400], 12)).toEqual([0, 812, 1624])
    expect(pageTops([], 12)).toEqual([])
  })
})

describe('pagesNear', () => {
  // Thirty pages of 800 with a gap of 12: a bank statement.
  const heights = Array.from({ length: 30 }, () => 800)
  const tops = pageTops(heights, 12)

  it('draws the first pages only when the view is at the top', () => {
    expect(pagesNear(tops, heights, 0, 600, 800)).toEqual([0, 1])
  })

  it('draws the page in view and about one page on either side', () => {
    expect(pagesNear(tops, heights, tops[15], 600, 800)).toEqual([14, 15, 16])
  })

  it('always has the page the view starts on', () => {
    expect(pagesNear(tops, heights, 0, 0, 0)).toEqual([0])
  })
})
