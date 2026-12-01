import { describe, expect, it } from 'vitest'
import {
  VIEWER_ZOOM_FIT,
  VIEWER_ZOOM_STEPS,
  canZoomIn,
  canZoomOut,
  isSideways,
  turnClockwise,
  viewerKeyAction,
  zoomIn,
  zoomOut,
  zoomPercent,
  type ViewerKeyEvent,
} from '../view'

const key = (k: string, over: Partial<ViewerKeyEvent> = {}): ViewerKeyEvent => ({
  key: k,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  defaultPrevented: false,
  targetIsEditable: false,
  ...over,
})

describe('zoom steps', () => {
  it('runs from 50 to 300 percent with the fitted width in between', () => {
    expect(VIEWER_ZOOM_STEPS[0]).toBe(0.5)
    expect(VIEWER_ZOOM_STEPS[VIEWER_ZOOM_STEPS.length - 1]).toBe(3)
    expect(VIEWER_ZOOM_STEPS).toContain(VIEWER_ZOOM_FIT)
  })

  it('steps up and down from the fitted width', () => {
    expect(zoomIn(1)).toBe(1.25)
    expect(zoomOut(1)).toBe(0.75)
  })

  it('steps from a zoom between two steps to the nearest one in that direction', () => {
    expect(zoomIn(1.1)).toBe(1.25)
    expect(zoomOut(1.1)).toBe(1)
  })

  it('stays at the ends', () => {
    expect(zoomIn(3)).toBe(3)
    expect(zoomOut(0.5)).toBe(0.5)
    expect(canZoomIn(3)).toBe(false)
    expect(canZoomOut(0.5)).toBe(false)
    expect(canZoomIn(1)).toBe(true)
    expect(canZoomOut(1)).toBe(true)
  })

  it('names the zoom as a whole percent', () => {
    expect(zoomPercent(1)).toBe(100)
    expect(zoomPercent(1.25)).toBe(125)
    expect(zoomPercent(0.75)).toBe(75)
  })
})

describe('rotation', () => {
  it('turns a quarter clockwise and comes back round', () => {
    expect(turnClockwise(0)).toBe(90)
    expect(turnClockwise(90)).toBe(180)
    expect(turnClockwise(180)).toBe(270)
    expect(turnClockwise(270)).toBe(0)
  })

  it('knows which turns lay the page on its side', () => {
    expect(isSideways(0)).toBe(false)
    expect(isSideways(90)).toBe(true)
    expect(isSideways(180)).toBe(false)
    expect(isSideways(270)).toBe(true)
  })
})

describe('viewerKeyAction', () => {
  it('maps the viewer keys', () => {
    expect(viewerKeyAction(key('+'))).toBe('zoom_in')
    expect(viewerKeyAction(key('='))).toBe('zoom_in')
    expect(viewerKeyAction(key('-'))).toBe('zoom_out')
    expect(viewerKeyAction(key('0'))).toBe('fit')
    expect(viewerKeyAction(key('r'))).toBe('rotate')
    expect(viewerKeyAction(key('R'))).toBe('rotate')
    expect(viewerKeyAction(key('f'))).toBe('fullscreen')
    expect(viewerKeyAction(key('F'))).toBe('fullscreen')
  })

  it('ignores every other key', () => {
    expect(viewerKeyAction(key('j'))).toBeNull()
    expect(viewerKeyAction(key('Escape'))).toBeNull()
    expect(viewerKeyAction(key('Enter'))).toBeNull()
  })

  it('never acts while typing in a field', () => {
    expect(viewerKeyAction(key('f', { targetIsEditable: true }))).toBeNull()
    expect(viewerKeyAction(key('-', { targetIsEditable: true }))).toBeNull()
  })

  it('leaves the browser its own zoom and shortcuts', () => {
    expect(viewerKeyAction(key('+', { metaKey: true }))).toBeNull()
    expect(viewerKeyAction(key('0', { ctrlKey: true }))).toBeNull()
    expect(viewerKeyAction(key('r', { altKey: true }))).toBeNull()
  })

  it('does nothing for a key already handled or still composing', () => {
    expect(viewerKeyAction(key('f', { defaultPrevented: true }))).toBeNull()
    expect(viewerKeyAction(key('f', { isComposing: true }))).toBeNull()
  })
})
