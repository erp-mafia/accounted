export default {
  rule: 'agi-period-marked-filed',
  says: "An AGI redovisningsperiod is marked as filed outside Accounted when its arbetsgivardeklaration deadline is marked done, for pay already paid out at the mark. It stops the asking and never stands in for Skatteverket's kvittens (agi-period-filed).",
  home: 'src/lib/deadlines/agi-period-filed.ts: agiPeriodMarkedFiled, and readAgiFilingMark for the run page',
  why: 'The payroll checklist read only the kvittens, so a company that filed on skatteverket.se and marked the month as filed was still asked for the AGI, and the checklist never moved to the next month.',
  match: [/\.eq\(\s*['"]tax_deadline_type['"],\s*['"]arbetsgivardeklaration['"]\s*\)/],
  sanctioned: ['lib/deadlines/agi-period-filed.ts'],
  allowed: {
    'lib/modules/obligations.ts': 'reads the marked deadlines of several payout months in one query, for the switch-off gate.',
    'lib/salary/late-days.ts': 'the late-day gate reads the deadline together with a declaration awaiting signature, which counts there too.',
    'lib/payments/orders/skattekonto-sources.ts': 'reads the deadline row for the payment source of the month, beside its declaration.',
  },
}
