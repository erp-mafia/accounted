export default {
  rule: 'supplier-invoice-decision-facts',
  says: "What a person reads before attesting a supplier invoice (the account its cost lands on, how that compares with the supplier's earlier invoices, its verifikat, its picture, a payment that seems made) is read in one place, loadSupplierInvoiceDecisionFacts, for every door the yes is given at.",
  home: 'src/lib/supplier-invoices/decision-facts.ts: loadSupplierInvoiceDecisionFacts (the account rule: account-reason.ts)',
  why: 'Each door read its own part of the invoice: the mail showed no account, Hem showed the account without a reason, and an invoice whose file sits on its verifikat had no picture in two of them.',
  match: [
    // The comparison with the earlier invoices, or the account read off the rows, worked out outside the read.
    /\b(?:accountReasonOf|costAccountsOf)\s*\(/,
  ],
  sanctioned: ['lib/supplier-invoices/account-reason.ts', 'lib/supplier-invoices/decision-facts.ts'],
  allowed: {
    'lib/supplier-invoices/attest-accounts.ts': 'keeps the accounts a yes was given for and compares them with now; it shows nobody anything',
    'components/decision-inbox/row-face.ts': "names the account on the list row of an invoice a proposal has not registered yet, off the proposal's own rows; opened, the row reads the facts",
  },
}
