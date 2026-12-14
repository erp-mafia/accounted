export default {
  rule: 'approval-after-failed-write',
  says: 'An approval of what an employee reported (absence, worked hours, an expense) whose write failed is approved when the database refuses to release its claim because what it writes is there (the days in the calendar, the registered expense claim), else released, and never released once it took over a lapsed claim; its write is sent within a minute of asking for the claim.',
  home: 'src/lib/salary/report-claim.ts: failedWriteOutcome, approvalWriteWindow',
  why: 'Worked hours had the rules and absence did not: an absence approval that lost the answer to its write sent the request back to wait, where it could be rejected, with its days in the calendar.',
  match: [
    // A flow that reads the refused release itself, or keeps a deadline of its own.
    /[!=]==\s*['"]EMPLOYEE_[A-Z_]+_(?:DAYS?|CLAIM)_REGISTERED['"]/,
    /\bAPPROVAL_WRITE_WINDOW_MS\s*=/,
  ],
  sanctioned: ['lib/salary/report-claim.ts'],
}
