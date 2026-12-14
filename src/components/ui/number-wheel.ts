import type { WheelEvent } from 'react'

/**
 * A number field never changes under the mouse wheel. The browser steps a
 * focused <input type="number"> when the wheel turns over it, so scrolling
 * the page with the pointer resting on a price turned 20000 into 19998 with
 * nothing on screen saying so. Dropping focus lets the wheel scroll the page.
 *
 * The shared Input (components/ui/input.tsx) does this itself. A bare
 * <input type="number"> passes this as its onWheel.
 */
export function blurNumberFieldOnWheel(event: WheelEvent<HTMLInputElement>): void {
  if (event.currentTarget.type === 'number') event.currentTarget.blur()
}
