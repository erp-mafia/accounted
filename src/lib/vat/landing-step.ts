import type { VatDeclarationRutor } from '@/types'

/** A period whose declaration has no amount in any ruta: nothing to book or pay. */
export function isNilVatDeclaration(rutor: VatDeclarationRutor): boolean {
  return Object.values(rutor).every((value) => !value)
}

/**
 * The step the moms page opens on. Presentation only: every step stays
 * reachable from the stepper whatever this returns.
 *
 * - 1 (Kontrollera) while a check blocks filing, and for a period with no
 *   amount in any ruta: opening that on Granska put "Nästa: Bokför momsen"
 *   in front of someone with nothing to book.
 * - 4 (Lämna in), where the signing link is, for a declaration someone came
 *   here to sign (`toSign`, vatReturnToSignHref), unless a check blocks: the
 *   books then say something else than what waits to be signed.
 * - 2 (Granska) otherwise.
 */
export function vatLandingStep(input: { checksBlocked: boolean; rutor: VatDeclarationRutor; toSign?: boolean }): 1 | 2 | 4 {
  if (input.checksBlocked) return 1
  if (input.toSign) return 4
  return isNilVatDeclaration(input.rutor) ? 1 : 2
}
