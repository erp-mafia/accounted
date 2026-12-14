/**
 * The NE-bilaga sida 2 rutor after R29 that the year-end preview fills and
 * that carry a fält code (SKV 2161; the same codes in the 2025P4 and 2026P4
 * field tables, official-ne-fields.json), in the form's order. The sums R33,
 * R35 and R42 have no code; R15-R28 and R44-R46 are not computed, and the
 * result R47 or R48, which leaves them out, is shown but never filed.
 *
 * The SRU file carries one of these only when the owner has confirmed its
 * figure and the figure has not moved since (lib/bokslut/enskild-firma/
 * ne-sida2-confirmed.ts): a figure from the books and the owner's inputs is
 * never filed on its own.
 */
export const NE_SIDA2_FIELD_CODES = {
  R30: '7708',
  R31: '7607',
  R32: '7608',
  R34: '7709',
  R36: '7710',
  R37: '7609',
  R38: '7711',
  R39: '7712',
  R40: '7610',
  R41: '7713',
  R43: '7714',
} as const

export type NeSida2Ruta = keyof typeof NE_SIDA2_FIELD_CODES

export const NE_SIDA2_RUTOR = Object.keys(NE_SIDA2_FIELD_CODES) as NeSida2Ruta[]

/** Numeriskt_A in the field tables (R39 7712, R41 7713): any sign. The others are Numeriskt_B: 0 and up. */
const SIGNED_RUTOR: ReadonlySet<NeSida2Ruta> = new Set(['R39', 'R41'])

/** Whether the field can hold the amount: a non-zero amount, never negative in a Numeriskt_B field. */
export function neSida2Writable(ruta: NeSida2Ruta, amount: number): boolean {
  if (!Number.isInteger(amount) || amount === 0) return false
  return amount > 0 || SIGNED_RUTOR.has(ruta)
}
