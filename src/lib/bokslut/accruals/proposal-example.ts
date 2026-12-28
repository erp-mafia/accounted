import type { AccrualProposal } from './types'

/**
 * A made-up proposal for the API reference (lib/operations/accruals-proposal.ts):
 * the change of the vacation liability as accrual-detector.ts answers it, two
 * employees whose liability grew from 20 000 kr to 30 000 kr. Here, beside the
 * detector, because it spells out the BAS accounts the detector books.
 */
export const VACATION_LIABILITY_PROPOSAL_EXAMPLE: AccrualProposal = {
  kind: 'vacation_liability_change',
  label: 'Ökning av semesterlöneskuld (10000 kr + avgifter)',
  description:
    'Justering av 2920 mot 7290 plus 31,42 % sociala avgifter på 2940 mot 7519. Saldot på 2920 rullas vidare till nästa år (ingen vändning).',
  amount: 13142,
  lines: [
    { account_number: '7290', debit_amount: 10000, credit_amount: 0, line_description: 'Förändring av semesterlöneskuld' },
    { account_number: '2920', debit_amount: 0, credit_amount: 10000, line_description: 'Upplupna semesterlöner' },
    { account_number: '7519', debit_amount: 3142, credit_amount: 0, line_description: 'Sociala avgifter på upplupen semester (31,42 %)' },
    { account_number: '2940', debit_amount: 0, credit_amount: 3142, line_description: 'Upplupna sociala avgifter på semester' },
  ],
  reverses_on: null,
  warnings: [],
  computation: {
    current_2920: 20000,
    closing_target: 30000,
    delta: 10000,
    avgifter_rate: 0.3142,
    avgifter_delta: 3142,
    employee_rows: 2,
    vacation_year_start: '2026-04-01',
  },
}
