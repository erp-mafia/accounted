/**
 * How the underlag viewer (components/bookkeeping/DocumentViewerPane) shows a
 * document: its zoom, its rotation and the keys that change them. Pure.
 *
 * The zoom is a multiple of the fitted width: 1 is the page as wide as the
 * pane, which is what "fit to width" goes back to.
 */

export const VIEWER_ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3] as const
export const VIEWER_ZOOM_FIT = 1

const MIN_ZOOM = VIEWER_ZOOM_STEPS[0]
const MAX_ZOOM = VIEWER_ZOOM_STEPS[VIEWER_ZOOM_STEPS.length - 1]
/** Two zooms closer than this are the same step. */
const SAME_STEP = 1e-6

/** The next step up, or the largest when there is none. */
export function zoomIn(zoom: number): number {
  return VIEWER_ZOOM_STEPS.find((step) => step > zoom + SAME_STEP) ?? MAX_ZOOM
}

/** The next step down, or the smallest when there is none. */
export function zoomOut(zoom: number): number {
  for (let i = VIEWER_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (VIEWER_ZOOM_STEPS[i] < zoom - SAME_STEP) return VIEWER_ZOOM_STEPS[i]
  }
  return MIN_ZOOM
}

export function canZoomIn(zoom: number): boolean {
  return zoom < MAX_ZOOM - SAME_STEP
}

export function canZoomOut(zoom: number): boolean {
  return zoom > MIN_ZOOM + SAME_STEP
}

/** The zoom as a whole percent of the fitted width. */
export function zoomPercent(zoom: number): number {
  return Math.round(zoom * 100)
}

/** A clockwise turn of the page, in degrees. */
export type QuarterTurn = 0 | 90 | 180 | 270

export function turnClockwise(rotation: QuarterTurn): QuarterTurn {
  return ((rotation + 90) % 360) as QuarterTurn
}

/** Whether a turn swaps the page's width and height. */
export function isSideways(rotation: QuarterTurn): boolean {
  return rotation === 90 || rotation === 270
}

export type ViewerKeyAction = 'zoom_in' | 'zoom_out' | 'fit' | 'rotate' | 'fullscreen'

export interface ViewerKeyEvent {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  defaultPrevented: boolean
  isComposing?: boolean
  /** The key went to a field (input, textarea, select, contentEditable). */
  targetIsEditable: boolean
}

/**
 * What a key does to the viewer: + and = zoom in, - zooms out, 0 fits the
 * width, R turns the page, F toggles full screen. Never while typing in a
 * field, and never with a modifier: Cmd/Ctrl with + - 0 is the browser's own
 * zoom. Shift is allowed, it is how some layouts type +.
 */
export function viewerKeyAction(event: ViewerKeyEvent): ViewerKeyAction | null {
  if (event.defaultPrevented || event.isComposing || event.targetIsEditable) return null
  if (event.metaKey || event.ctrlKey || event.altKey) return null
  switch (event.key) {
    case '+':
    case '=':
      return 'zoom_in'
    case '-':
      return 'zoom_out'
    case '0':
      return 'fit'
    case 'r':
    case 'R':
      return 'rotate'
    case 'f':
    case 'F':
      return 'fullscreen'
    default:
      return null
  }
}
