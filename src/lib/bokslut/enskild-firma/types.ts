/**
 * EF tax mechanisms are declaration-only: they NEVER produce journal
 * entries. The shapes here are intentionally distinct from the AB
 * `ProposedDisposition` to make the booking distinction visible at the
 * type level: every EF calculator returns an `EfDeclarationItem` and the
 * UI / NE-bilaga consumes them, but the bokkeeping engine never sees them.
 */
export type EfDeclarationKind =
  | 'egenavgifter'
  | 'rantefordelning_positive'
  | 'rantefordelning_negative'
  | 'periodiseringsfond_avsattning'
  | 'periodiseringsfond_ateforing'
  | 'expansionsfond_avsattning'
  | 'expansionsfond_ateforing'
  | 'pensionssparande'

export interface EfDeclarationItem {
  kind: EfDeclarationKind
  /** Short Swedish label for UI cards. */
  label: string
  /** One-sentence Swedish explanation. */
  description: string
  /** SEK amount displayed. Always positive. */
  amount: number
  /** NE-bilaga ruta this affects (e.g. "R30", "R34", "R43"). Surfaced so
   *  users know where the number lands when they file. */
  ne_ruta: string
  /** Calculator-specific breakdown for the "Visa beräkning" panel. */
  computation: Record<string, unknown>
  /** Soft warnings. Never blockers. */
  warnings: string[]
}

/**
 * NE-bilaga sida 2 (SKV 2161) as the preview fills it, whole kronor, one
 * definition per ruta. The sums follow the form: R29 = R12 + R13..R28,
 * R33 = R29 - R30 + R31 + R32, R35 = R33 - R34,
 * R42 = R35 - R36 + R37 - R38 - R39 + R40 - R41, and R47 or R48 = R42 - R43
 * (+ R44-R46). R12 is the booked result (R11); R13 and R14 are read from the
 * BAS accounts the chart names as not deductible and not taxable; R38 is the
 * owner's own pension savings, R39 24,26 % of it; R15-R28 and R44-R46 are not
 * computed (0).
 */
export interface EfNeRutor {
  /** Bokfört resultat, carried over from R11. */
  R12: number
  /** Bokförda kostnader som inte ska dras av. */
  R13: number
  /** Bokförda intäkter som inte ska tas upp. */
  R14: number
  R29: number
  R30: number
  R31: number
  R32: number
  R33: number
  R34: number
  R35: number
  R36: number
  R37: number
  /** Egna pensionspremier eller inbetalning på pensionssparkonto (the owner's figure). */
  R38: number
  /** Särskild löneskatt på pensionssparavdrag i R38: 24,26 % of R38. */
  R39: number
  R40: number
  R41: number
  R42: number
  R43: number
  /** Överskott: the result when it is 0 or more (ink1-transfers.ts, neResult). */
  R47: number
  /** Underskott, without its sign: the result when it is below 0. */
  R48: number
}

/**
 * R12-R14 as the form names them (Skatteverket's labels, Swedish in every
 * locale): the booked result and the two adjustments the books give. R12 is
 * shown like a sum, always.
 */
export const EF_NE_BOOKED_ROWS: ReadonlyArray<{ ruta: 'R12' | 'R13' | 'R14'; label: string; sum?: boolean }> = [
  { ruta: 'R12', label: 'Bokfört resultat', sum: true },
  { ruta: 'R13', label: 'Bokförda kostnader som inte ska dras av' },
  { ruta: 'R14', label: 'Bokförda intäkter som inte ska tas upp' },
]

/**
 * R38 and R39 as the blankett prints them (SKV 2161), Swedish in every
 * locale. The field-name table words R38 differently ("som dras av i
 * näringsverksamheten"); the owner reads the blankett.
 */
export const EF_NE_PENSION_ROWS: ReadonlyArray<{ ruta: 'R38' | 'R39'; label: string }> = [
  { ruta: 'R38', label: 'Egna pensionspremier eller inbetalning på pensionssparkonto i näringsverksamheten' },
  { ruta: 'R39', label: 'Särskild löneskatt på pensionssparavdrag i R38' },
]

/**
 * A field under "Övriga uppgifter" on NE-bilagan. Named by its SRU fältkod,
 * which is the same in the 2025P4 and 2026P4 packages, while the punkt
 * number on the form shifts between years.
 */
export interface EfOvrigUppgift {
  faltkod: '8009' | '8010' | '8011' | '8012'
  label: string
  amount: number
}
