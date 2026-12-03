export default {
  rule: 'invoicer-issues-unpaid',
  says: 'The invoicing role (Fakturering) never issues an invoice already paid (mark-sent paid_at_issue), on any door: that would also register the payment.',
  home: 'src/lib/auth/invoicer-role.ts: roleMayIssueInvoicePaid (the answer: INVOICER_PAID_AT_ISSUE_REFUSAL)',
  why: 'The dashboard mark-sent refused the role inline, so v1 mark-sent, which promised the same refusal, issued an invoicer key\'s invoice paid.',
  match: [
    // paid_at_issue and the invoicer role tested on one line, either order
    /paid_?at_?issue\w*[^\n]*(?:\bisInvoicerRole\(|===?\s*(?:['"`]invoicer['"`]|INVOICER_ROLE\b))/i,
    /(?:\bisInvoicerRole\(|===?\s*(?:['"`]invoicer['"`]|INVOICER_ROLE\b))[^\n]*paid_?at_?issue/i,
    // the refusal's code written by hand
    /['"`]INVOICER_PAID_AT_ISSUE_NOT_ALLOWED['"`]/,
  ],
  sanctioned: ['lib/auth/invoicer-role.ts'],
}
