import { usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { isLegalPersonOrgNumber, registrationNumberKey } from '@/lib/invariants/org-number'
import { mapEntityType } from './entity-type-map'

/** True for a register row that is a sole trader's firm: a person-shaped number or the form says so. */
export function isSoleTrader(orgNumber: string | null | undefined, legalForm: string | null | undefined): boolean {
  const key = registrationNumberKey(orgNumber)
  if (key && !isLegalPersonOrgNumber(key)) return true
  const form = mapEntityType(legalForm)
  return !!form && usesPersonnummerAsOrgNumber(form)
}

/**
 * Whether the name, the business description and the representatives the
 * register holds for a firm belong to a Bolagsverket registration that has
 * ended, so that none of them is the firm's today.
 *
 * A sole trader is its owner, identified by the owner's personnummer, not a
 * legal person Bolagsverket creates. What Bolagsverket registers for one
 * (handelsregisterlagen) is its firm name and what the business does, with
 * the owner as innehavare, and the business goes on without it. When that
 * registration ends ("Avregistrerad p g a verksamheten upphört",
 * "Avregistrerad p.g.a. ny innehavare", "Avförd enligt 17 §
 * handelsregisterlagen"), the register keeps the firm name as the firm's
 * name, the description, and the innehavare with no end date, under the name
 * the owner had then, also while SCB says the owner trades again today. All
 * are former: the firm has no registered name until the owner registers one,
 * and its name is the owner's to choose.
 *
 * Any other form struck off is the legal person itself ending, and its name
 * stays its name.
 *
 * `struckOff` is the register's own answer: Lens `isCeased` for a search
 * document (tic/lib/lens-status.ts), the ceased marks a cached snapshot
 * kept (snapshot-firm.ts).
 */
export function isRegisteredFirmLapsed(
  firm: { registrationNumber: string | null | undefined; legalEntityType: string | null | undefined },
  struckOff: boolean,
): boolean {
  return struckOff && isSoleTrader(firm.registrationNumber, firm.legalEntityType)
}
