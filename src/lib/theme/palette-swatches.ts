/**
 * The ready colours of the palette maker ("Make your own colours"). Every main
 * colour reads on every background here as it is (custom-palette.test.ts), so
 * a ready choice is never made darker than the dot that was picked.
 */

import { getContrastRatio } from '@/lib/invoices/contrast-check'

/** The check on a dot: white where white shows on it (3:1, a graphic), else the ink. */
const checkOn = (hex: string) => (getContrastRatio('#FFFFFF', hex) >= 3 ? '#FFFFFF' : '#17140F')

const swatches = <Key extends string>(list: readonly (readonly [hex: string, key: Key])[]) =>
  list.map(([hex, key]) => ({ hex, key, check: checkOn(hex) }))

/** `key` names the colour in the messages (look.swatch_<key>). */
export const PALETTE_SWATCHES = {
  main: swatches([
    ['#1F5FA8', 'blue'],
    ['#3B4A9C', 'indigo'],
    ['#0F736C', 'teal'],
    ['#2F6F5E', 'green'],
    ['#7C5F10', 'ochre'],
    ['#A64927', 'rust'],
    ['#B53764', 'pink'],
    ['#7A3E9D', 'purple'],
    ['#4B5563', 'grey'],
    ['#17140F', 'black'],
  ]),
  background: swatches([
    ['#FFFFFF', 'white'],
    ['#F7F5EF', 'warm'],
    ['#F4F7FB', 'cool'],
    ['#F3F8F3', 'mint'],
    ['#FBF4EE', 'peach'],
  ]),
}
