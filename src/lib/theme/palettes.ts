export const PALETTE_VALUES = ['neutral', 'indigo', 'forest', 'sand'] as const

export type Palette = (typeof PALETTE_VALUES)[number]

/** The choice of a palette a person made: this prefix and its id (lib/theme/custom-palette). */
export const CUSTOM_PALETTE_PREFIX = 'custom:' as const
export type CustomPaletteChoice = `${typeof CUSTOM_PALETTE_PREFIX}${string}`

/** What a person has chosen: one of the shipped palettes, or one they made. */
export type PaletteChoice = Palette | CustomPaletteChoice

export const DEFAULT_PALETTE: Palette = 'neutral'
export const PALETTE_STORAGE_KEY = 'accounted-palette'
/** The list of palettes a person made, on this device (lib/theme/custom-palette). */
export const CUSTOM_PALETTES_STORAGE_KEY = 'accounted-custom-palettes'
/**
 * The CSS of the chosen palette when it is one a person made, with its id: the
 * no-flash script (palette-init-script.ts) puts it on the page before the
 * first paint, without the generator. It is written again from the picked
 * colours on every load, so it follows any change to the generator.
 */
export const CUSTOM_PALETTE_CSS_STORAGE_KEY = 'accounted-palette-css'
/** The <style> element that holds a palette a person made. */
export const CUSTOM_PALETTE_STYLE_ID = 'accounted-custom-palette'
/**
 * Fired on window each time a palette is put on <html> (palette-page.ts): the
 * palette choices and ThemeColorSync follow it, the latter also between two
 * palettes a person made, which data-palette ("custom") does not tell apart.
 */
export const PALETTE_CHANGE_EVENT = 'accounted:palette-change'

export function isPalette(value: unknown): value is Palette {
  return typeof value === 'string' && PALETTE_VALUES.includes(value as Palette)
}
