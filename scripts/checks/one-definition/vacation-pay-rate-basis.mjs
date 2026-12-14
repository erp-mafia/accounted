export default {
  rule: 'vacation-pay-rate-basis',
  says: "employees.vacation_pay_rate is a percentage of all semesterlönegrundande pay under procentregeln and semesterersättning, of the rörliga lönedelar under sammalöneregeln, and of nothing under the rule none. A form shows the field for every rule that reads it.",
  home: 'src/lib/salary/vacation-pay-rate.ts: vacationPayRateBasis',
  why: 'The employee form listed the rules that show the field by hand and left sammalöneregeln out, so a save there cleared a collective agreement rate the calculation reads.',
  match: [/vacationRule === 'procentregeln' \|\| vacationRule === 'semesterersattning'/],
  sanctioned: [],
}
