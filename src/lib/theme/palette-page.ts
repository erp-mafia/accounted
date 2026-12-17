import {
  CUSTOM_PALETTE_CSS_STORAGE_KEY,
  CUSTOM_PALETTE_PREFIX,
  CUSTOM_PALETTE_STYLE_ID,
  DEFAULT_PALETTE,
  PALETTE_CHANGE_EVENT,
  PALETTE_STORAGE_KEY,
  isPalette,
  type Palette,
} from './palettes'

/**
 * Puts a palette on the page, as the no-flash script does on load
 * (palette-init-script.ts): its name in data-palette on <html> and, for one a
 * person made, its CSS in a <style> element, with the copy of that CSS the
 * script reads next time. Then tells the page (PALETTE_CHANGE_EVENT).
 *
 * Small on purpose: every page loads it, the generator (custom-palette.ts)
 * only where it is used.
 */
export function putPalette(palette: Palette | { id: string; css: string }): void {
  const root = document.documentElement
  let style = document.getElementById(CUSTOM_PALETTE_STYLE_ID)
  if (typeof palette === 'string') {
    style?.remove()
    root.dataset.palette = palette
  } else {
    if (!style) {
      style = document.createElement('style')
      style.id = CUSTOM_PALETTE_STYLE_ID
      document.head.appendChild(style)
    }
    if (style.textContent !== palette.css) style.textContent = palette.css
    root.dataset.palette = 'custom'
  }
  try {
    if (typeof palette === 'string') window.localStorage.removeItem(CUSTOM_PALETTE_CSS_STORAGE_KEY)
    else window.localStorage.setItem(CUSTOM_PALETTE_CSS_STORAGE_KEY, JSON.stringify(palette))
  } catch {
    // Storage blocked: this tab shows the palette, and the next load starts from the default.
  }
  window.dispatchEvent(new Event(PALETTE_CHANGE_EVENT))
}

/**
 * Puts the palette storage holds on the page: a shipped one by its name, one a
 * person made through the store, which is loaded for them only.
 */
export async function followStoredPalette(): Promise<void> {
  let stored: string | null = null
  try {
    stored = window.localStorage.getItem(PALETTE_STORAGE_KEY)
  } catch {
    // Storage the browser will not open (blocked site data): the default palette.
  }
  if (!stored?.startsWith(CUSTOM_PALETTE_PREFIX)) {
    putPalette(isPalette(stored) ? stored : DEFAULT_PALETTE)
    return
  }
  // Until the store is here, the copy the no-flash script applied. Its CSS is
  // still in <head>, but <html> loses its attributes when React has to draw
  // the whole document again (a failed hydration).
  if (document.getElementById(CUSTOM_PALETTE_STYLE_ID)) document.documentElement.dataset.palette = 'custom'
  await import('./palette-store').then(
    (store) => store.showChosenPalette(),
    () => {
      // Not loaded (offline, or a file replaced by a deploy): that copy stays.
    },
  )
}
