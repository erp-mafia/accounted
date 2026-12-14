export default {
  rule: 'expense-report-holds-receipt',
  says: "An employee's expense report is open, and holds its receipt, while it is pending or approving: the deletion rule, the queueing of a typed document in Underlag, the Dokument review queues, the list of documents not on a verifikat, the Utlägg menu probe, the waiting list and the package's open obligation all ask the same statuses.",
  home: 'src/lib/documents/expense-report-hold.ts: OPEN_EXPENSE_REPORT_STATUSES, documentsHeldByOpenExpenseReports',
  why: 'Each reader had its own idea of which reports hold a receipt: the deletion rule kept the receipt of a rejected report, while the queueing and the review queues knew of no hold and offered the receipt of a waiting report for a second booking.',
  match: [
    // The open statuses written out beside the table, or defined a second time.
    /employee_expense_reports[^\n]*['"](?:pending|approving)['"]/,
    /\bOPEN_EXPENSE_REPORT_STATUSES\s*=/,
  ],
  sanctioned: ['lib/documents/expense-report-hold.ts'],
}
