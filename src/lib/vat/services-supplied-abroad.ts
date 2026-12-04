/**
 * Tjänster tillhandahållna utomlands to a private customer outside the EU
 * (ML 2023:200 6 kap. 58-59 §§).
 *
 * A Swedish seller's service to a private person is as a rule supplied in
 * Sweden and carries Swedish VAT wherever the buyer lives (6 kap. 35 §). The
 * services 6 kap. 59 § lists are the exception: rights and licences,
 * advertising, the work of advisers, engineers, consultants, lawyers and
 * auditors, data processing and information, banking, finance and insurance,
 * staffing, hire of movable property other than means of transport,
 * undertakings to refrain, and access to and transmission through electricity,
 * gas, heat and cooling networks. Supplied to someone who is not a
 * beskattningsbar person and who "är etablerad, är bosatt eller stadigvarande
 * vistas utanför EU", they are supplied abroad (58 § första stycket): no
 * Swedish VAT, and Skatteverket wants the sale in fält 40 of the
 * momsdeklaration. Used and enjoyed in Sweden, they are supplied here after
 * all (58 § andra stycket).
 *
 * Which of a customer's services are 59 § services, and where they are used,
 * no field can show: the customer card carries the seller's statement
 * (customers.services_supplied_abroad). This module says when the card can
 * carry it and when it applies; lib/invoices/vat-rules.ts turns it into the
 * invoice's treatment (0 %, export, ruta 40, the fixed notice).
 */
import type { CustomerType } from '@/types'
import { isAssignedCountryCode, normalizeCountryCode } from './country-codes'
import { isEuMemberCountry } from './eu-countries'

/**
 * Territories ML 2 kap. 21 § andra stycket treats as the EU beside the
 * members' own: Monaco and the Isle of Man. Akrotiri and Dhekelia have no
 * country code of their own.
 */
const EQUATED_WITH_THE_EU: ReadonlySet<string> = new Set(['MC', 'IM'])

/**
 * True when a person whose card says this country lives outside the EU in the
 * sense of ML 2 kap. 21-22 §§: not in a member state, Monaco or the Isle of
 * Man. A third territory with a code of its own (Åland, the Channel Islands,
 * the French overseas departments) is outside. Sweden is inside, and so is
 * an unknown or unassigned code: the rule then falls back to Swedish VAT.
 */
export function livesOutsideEu(country: string | null | undefined): boolean {
  const code = normalizeCountryCode(country)
  if (!code || !isAssignedCountryCode(code)) return false
  return !isEuMemberCountry(code) && !EQUATED_WITH_THE_EU.has(code)
}

/**
 * Whether a customer card can carry the choice at all: a private person
 * (customer_type individual, someone who is not a beskattningsbar person)
 * living outside the EU. The database holds the first half
 * (customers_services_supplied_abroad_check); the country is read here.
 */
export function canHoldServicesSuppliedAbroad(
  customerType: CustomerType | string | null | undefined,
  country: string | null | undefined,
): boolean {
  return customerType === 'individual' && livesOutsideEu(country)
}

/**
 * Whether the customer's services are supplied abroad under 6 kap. 58-59 §§:
 * the card states it and can carry it. Read again on every use, so a card
 * whose country has moved into the EU gives Swedish VAT, never 0 %.
 */
export function servicesSuppliedAbroadApply(
  customerType: CustomerType | string | null | undefined,
  country: string | null | undefined,
  servicesSuppliedAbroad: boolean | null | undefined,
): boolean {
  return servicesSuppliedAbroad === true && canHoldServicesSuppliedAbroad(customerType, country)
}

/** The refusal when a card that cannot carry the choice is given it. */
export const SERVICES_SUPPLIED_ABROAD_NOT_ALLOWED_MESSAGES = {
  sv: 'Tjänster utomlands enligt 6 kap. 58-59 §§ mervärdesskattelagen kan bara väljas för en privatperson som bor utanför EU.',
  en: 'Services supplied abroad under ML 6 kap. 58-59 §§ can only be chosen for an individual customer who lives outside the EU.',
} as const
