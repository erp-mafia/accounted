/**
 * Holders resident abroad. A dividend from a Swedish aktiebolag to a
 * recipient who is not taxed in Sweden carries kupongskatt: 30 percent of the
 * dividend (kupongskattelagen 1970:624 5 §), which a company outside
 * Euroclear withholds at the payout (13-14 §§) and pays to Skatteverket with
 * the recipients' forms within four months (15 §), often lowered by a
 * skatteavtal. Accounted neither withholds nor reports kupongskatt, so a
 * dividend that reaches such a holder is not booked here, and KU31 (the
 * kontrolluppgift for recipients taxed in Sweden) leaves the holder out
 * without blocking the file for the others.
 *
 * A holder counts as resident abroad on what the aktiebok keeps for it: a
 * postal address in another country, or an "annat identifieringsnummer"
 * (ABL 5:5) with no Swedish personnummer or organisationsnummer.
 */
import type { RegisterParty } from '../types'

export function isForeignHolder(party: RegisterParty | undefined): boolean {
  if (!party) return false
  const country = party.address?.country?.trim().toUpperCase()
  if (country && country !== 'SE') return true
  if (!party.foreign_id_masked) return false
  return party.kind === 'company' ? !party.org_number : !party.personnummer_masked
}

/** The refusal's sentence, naming the holders. */
export function kupongskattMessageSv(names: readonly string[]): string {
  const who = names.filter(Boolean).join(', ') || 'en aktieägare'
  return `Utdelningen går till ${who} med hemvist utomlands. Sådan utdelning beskattas med kupongskatt, 30 procent som bolaget håller inne vid utbetalningen (kupongskattelagen 5 och 14 §§). Accounted hanterar inte kupongskatt ännu, så utdelningen kan inte bokföras här.`
}
