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
import type { ArticleType, CustomerType } from '@/types'
import { isAssignedCountryCode, isEuVatAreaCountry, normalizeCountryCode } from './country-codes'

/**
 * True when a person whose card says this country lives outside the EU in the
 * sense of ML 2 kap. 21-23 §§, read through the repo's one definition of the
 * EU VAT area (isEuVatAreaCountry: the members, and Monaco, whose
 * transactions 23 § 1 p. treats as France's). 21 § andra stycket also names
 * the Isle of Man, but 23 § 2 p. treats a transaction "avsedd för" the Isle of
 * Man as one for the United Kingdom, which has been outside the EU since
 * 2021: a person living there lives outside. So does a third territory with a
 * code of its own (22 §: Åland, the Channel Islands, the French overseas
 * departments). Sweden is inside, and so is an unknown or unassigned code:
 * the rule then falls back to Swedish VAT.
 */
export function livesOutsideEu(country: string | null | undefined): boolean {
  const code = normalizeCountryCode(country)
  if (!code || !isAssignedCountryCode(code)) return false
  return !isEuVatAreaCountry(code)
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

/**
 * Whether one invoice line can be a service supplied abroad. 6 kap. 58-59 §§
 * cover the services 59 § lists, never goods: a line of a goods article
 * (vara) keeps Swedish VAT unless the goods are exported, which the invoice
 * states with its delivery country (10 kap. 64 §). A ROT, RUT or grön teknik
 * line is work done in or on a home in Sweden: none of it is on the 59 §
 * list, so it stays under the main rule (6 kap. 35 §), and work on the home
 * itself is a service connected with a property in Sweden (6 kap. 38 §).
 * Such a line takes the customer's domestic rate even when the card states
 * services supplied abroad.
 */
export function lineMayBeSuppliedAbroad(line: {
  article_type?: ArticleType | string | null
  deduction_type?: string | null
}): boolean {
  return line.article_type !== 'vara' && !line.deduction_type
}

/** The refusal when a card that cannot carry the choice is given it. */
export const SERVICES_SUPPLIED_ABROAD_NOT_ALLOWED_MESSAGES = {
  sv: 'Tjänster utomlands enligt 6 kap. 58-59 §§ mervärdesskattelagen kan bara väljas för en privatperson som bor utanför EU.',
  en: 'Services supplied abroad under ML 6 kap. 58-59 §§ can only be chosen for an individual customer who lives outside the EU.',
} as const
