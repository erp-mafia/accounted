export default {
  rule: 'invoice-copy-email',
  says: 'An issued invoice is emailed as a copy only where the copy send takes it: the file Accounted emailed and archived goes again as it was, else an unpaid faktura marked sent by hand, or whose email failed before it left, gets a fresh render, else there is no copy.',
  home: 'src/lib/invoices/resend-eligibility.ts: invoiceCopyEmail',
  why: "The invoice list's send planned an email copy of unpaid invoices that the copy send then refused, because the list asked a looser question than the send did.",
  match: [
    // The fresh-render half of the rule asked on its own, past the archived file.
    /\bisFreshCopyEligible\s*\(/,
  ],
  sanctioned: ['lib/invoices/resend-eligibility.ts'],
}
