export default {
  rule: 'kept-supplier-invoice-answer',
  says: 'The answer for a supplier invoice that a failed registration left in the register (SI_CREATE_KEPT_UNBOOKED) names the invoice and only what the app then lets a person do with it: Bokför, a delete, or support where neither takes it.',
  home: 'src/lib/supplier-invoices/kept-invoice.ts: keptInvoiceAnswer, called by keptInvoiceFailure (create.ts), the inbox conversion and the self-billing drafts',
  why: 'Three doors wrote the answer by hand with the one sentence of the registry, which told a person to delete a self-billing invoice and to book one without rows, both refused.',
  match: [
    // The answer built by hand.
    /[cC]ode: 'SI_CREATE_KEPT_UNBOOKED'/,
  ],
  sanctioned: ['lib/supplier-invoices/kept-invoice.ts'],
}
