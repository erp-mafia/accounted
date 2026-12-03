export default {
  rule: 'invoicer-issues-unpaid',
  says: 'The invoicing role (Fakturering) never issues an invoice already paid (mark-sent paid_at_issue), on any door: that would also register the payment.',
  home: 'src/lib/auth/invoicer-role.ts: roleMayIssueInvoicePaid (the answer: INVOICER_PAID_AT_ISSUE_REFUSAL)',
  why: 'The dashboard mark-sent refused the role inline, so v1 mark-sent, which promised the same refusal, issued an invoicer key\'s invoice paid.',
  match: [
    /paid_?at_?issue\w*[^\n]*\bisInvoicerRole\(/i,
    /\bisInvoicerRole\([^\n]*paid_?at_?issue/i,
    /\bcode:\s*['"`]INVOICER_PAID_AT_ISSUE_NOT_ALLOWED['"`]/,
  ],
  sanctioned: ['lib/auth/invoicer-role.ts'],
}
