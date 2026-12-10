export default {
  rule: 'salary-run-external-pay-lines',
  says: 'Whether a salary run takes its pay lines as given (salary_runs.external_pay_lines) is read through isExternalPayLinesRun, and the column is written on a new run only through externalPayLinesInsertColumns.',
  home: 'src/lib/salary/external-pay-lines.ts: isExternalPayLinesRun, externalPayLinesInsertColumns',
  why: 'Every door that derives, seeds or rewrites a pay row has to agree on the mark: one that read it differently would put a derived Grundlön or absence row on top of the payslip another system sent.',
  match: [
    // run.external_pay_lines === true / !== true / == null: the mark read by hand.
    /\bexternal_pay_lines\s*[!=]==?/,
    // external_pay_lines: true in a write: the mark set by hand.
    /\bexternal_pay_lines\s*:\s*true\b/,
    // run.external_pay_lines as a truthiness test or passed on: the mark read by hand.
    /\.external_pay_lines\b/,
  ],
  sanctioned: ['lib/salary/external-pay-lines.ts'],
  allowed: {},
}
