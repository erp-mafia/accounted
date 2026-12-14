/**
 * Where the NE-bilaga's results go on Inkomstdeklaration 1, and the result
 * itself (R47 or R48). The INK1 punkt and its name are Skatteverket's
 * field-name table for INK1, the same in 2025P4 and 2026P4:
 *
 *   R47 -> 10.1 Överskott av aktiv näringsverksamhet, 10.3 for passiv
 *   R48 -> 10.2 Underskott av aktiv näringsverksamhet, 10.4 for passiv
 *          (NE-bilagan: "R47 Överskott (+). Överförs till INK1 sidan 2, p. 10.1
 *          eller 10.3"; "R48 Underskott (-). Överförs till INK1 sidan 2, p. 10.2
 *          eller 10.4. Nästa år förs beloppet till R24.")
 *   R38 -> 10.6 Underlag för särskild löneskatt på pensionskostnader, eget
 *   R30 -> 11.1 Positiv räntefördelning
 *   R31 -> 11.2 Negativ räntefördelning
 *   R36 -> 12.1 Underlag för expansionsfondsskatt ökning
 *   R37 -> 12.2 Underlag för expansionsfondsskatt minskning
 *
 * Declaration-only: nothing here is booked.
 */
import type { EfNeRutor } from './types'

export type EfInk1Punkt = '10.1' | '10.2' | '10.3' | '10.4' | '10.6' | '11.1' | '11.2' | '12.1' | '12.2'

export interface EfInk1Transfer {
  ruta: 'R30' | 'R31' | 'R36' | 'R37' | 'R38' | 'R47' | 'R48'
  punkt: EfInk1Punkt
  /** The INK1 field's name, Swedish in every locale (the owner reads the blankett). */
  label: string
  /** Whole kronor, as the NE ruta holds it. */
  amount: number
}

/**
 * NE R47 or R48: "Här summerar du R12-R46" (Skatteverket, Fylla i NE-bilagan,
 * R47 and R48). R42 already sums R12 to R41, so the result is R42 less R43
 * plus R44 to R46, which the preview does not compute (0). One of the two is
 * 0; R48 holds the underskott without its sign, as the blankett prints it.
 */
export function neResult(r42: number, r43: number): Pick<EfNeRutor, 'R47' | 'R48'> {
  const sum = r42 - r43
  return { R47: Math.max(0, sum), R48: Math.max(0, -sum) }
}

/**
 * The amounts the owner carries from the NE-bilaga to Inkomstdeklaration 1, in
 * the declaration's order, each once and only when not 0. Passiv
 * näringsverksamhet takes 10.3 and 10.4 instead of 10.1 and 10.2 ("Om du har
 * aktiv näringsverksamhet för du över beloppet till punkt 10.1. Du som har
 * passiv näringsverksamhet för över beloppet till punkt 10.3.").
 */
export function ink1Transfers(
  rutor: Pick<EfNeRutor, 'R30' | 'R31' | 'R36' | 'R37' | 'R38' | 'R47' | 'R48'>,
  passive: boolean,
): EfInk1Transfer[] {
  const rows: EfInk1Transfer[] = [
    passive
      ? { ruta: 'R47', punkt: '10.3', label: 'Överskott av passiv näringsverksamhet', amount: rutor.R47 }
      : { ruta: 'R47', punkt: '10.1', label: 'Överskott av aktiv näringsverksamhet', amount: rutor.R47 },
    passive
      ? { ruta: 'R48', punkt: '10.4', label: 'Underskott av passiv näringsverksamhet', amount: rutor.R48 }
      : { ruta: 'R48', punkt: '10.2', label: 'Underskott av aktiv näringsverksamhet', amount: rutor.R48 },
    { ruta: 'R38', punkt: '10.6', label: 'Underlag för särskild löneskatt på pensionskostnader, eget', amount: rutor.R38 },
    { ruta: 'R30', punkt: '11.1', label: 'Positiv räntefördelning', amount: rutor.R30 },
    { ruta: 'R31', punkt: '11.2', label: 'Negativ räntefördelning', amount: rutor.R31 },
    { ruta: 'R36', punkt: '12.1', label: 'Underlag för expansionsfondsskatt, ökning', amount: rutor.R36 },
    { ruta: 'R37', punkt: '12.2', label: 'Underlag för expansionsfondsskatt, minskning', amount: rutor.R37 },
  ]
  return rows.filter((row) => row.amount !== 0)
}

/**
 * What the preview leaves out of R47 and R48, in Skatteverket's terms, and
 * where R45 goes besides (NE-bilagan: "beloppet förs även till p. 14.1 på
 * INK1").
 */
export const R44_R46_NOT_COMPUTED =
  'R44-R46 (sjukpenning, allmänt avdrag vid konstnärlig eller nystartad näringsverksamhet och underskott som utnyttjas i kapital) räknas inte här. Har du sådana belopp ändras R47 eller R48, och ett allmänt avdrag i R45 förs även till Inkomstdeklaration 1 punkt 14.1.'

/** The blankett's sentence on an underskott, said when there is one. */
export const R48_TO_R24_NEXT_YEAR = 'Underskottet i R48 förs nästa år till R24 (NE-bilagan).'
