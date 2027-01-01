/**
 * The terms of a new employee that somebody has to see before saying yes:
 * what the register fills in when nobody says otherwise, and what a proposal
 * states of the rest.
 */

type Terms = Readonly<Record<string, unknown>>

/**
 * What the register says of everyone (CreateEmployeeSchema's defaults; the
 * card's test holds the two together). Left out of a proposal's review, so
 * that what differs from it is seen.
 */
export const EMPLOYEE_DEFAULTS: Terms = {
  employment_degree: 100,
  hours_per_week: 40,
  workdays_per_week: 5,
  f_skatt_status: 'a_skatt',
  is_sidoinkomst: false,
  vacation_rule: 'procentregeln',
  vacation_days_per_year: 25,
  semestertillagg_rate: 0.0043,
  vaxa_stod_eligible: false,
  workplace_several: false,
}

/** How long and how much the person works, in the order it is read. */
export const EMPLOYMENT_TERMS = ['employment_end', 'employment_degree', 'hours_per_week', 'workdays_per_week'] as const

/** What else decides the pay, the tax and the fees, in the order it is read. */
export const PAY_TERMS = [
  'f_skatt_status',
  'is_sidoinkomst',
  'tax_municipality',
  'jamkning_percentage',
  'jamkning_valid_from',
  'jamkning_valid_to',
  'extra_tax_amount',
  'extra_tax_percentage',
  'sports_compensation',
  'foreign_social_insurance_from',
  'foreign_social_insurance_to',
  'vacation_rule',
  'vacation_days_per_year',
  'semestertillagg_rate',
  'vacation_pay_rate',
  'vaxa_stod_eligible',
  'vaxa_stod_start',
  'vaxa_stod_end',
  'regional_support',
  'rd_deduction',
] as const

/**
 * The account the salary is paid to. Read on the card the proposal is
 * approved on, and nowhere a proposal is only shown.
 */
export const ACCOUNT_FIELDS = ['clearing_number', 'bank_account_number'] as const

/**
 * The terms a staged preview states beside the salary. The preview is read
 * where the proposal's params are not: in the approval view of a chat and in
 * the byrå's activity. Left to the card in the app: the account to pay to,
 * how to reach the person, and what the register files them under (employee
 * number, workplace, Fora, cost centre).
 */
export const STAGED_TERMS = [...EMPLOYMENT_TERMS, ...PAY_TERMS]

/** Those of them that are given and differ from what the register says of everyone. */
export function statedEmployeeTerms(employee: Terms): Record<string, unknown> {
  return Object.fromEntries(
    STAGED_TERMS.map((term) => [term, employee[term]] as const).filter(
      ([term, value]) => value != null && value !== false && value !== EMPLOYEE_DEFAULTS[term],
    ),
  )
}
