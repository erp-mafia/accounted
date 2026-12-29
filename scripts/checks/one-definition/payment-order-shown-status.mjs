export default {
  rule: 'payment-order-shown-status',
  says: 'The label of a payment order status on a row has one answer, shownStatus, which gives its chip too. The reasons under it come from paymentOrderNotes beside it.',
  home: 'src/components/payments/payment-order-status.ts: shownStatus',
  why: 'The salary run labelled its payments from the status column alone, so payments the bank kept unsigned in a stopped signing read I betalning there while Betalningar said that the signing had stopped.',
  match: [
    // t(`status_${order.status}`), or t(`status_${listedStatus(order)}`): the label read from the status alone.
    /\bstatus_\$\{(?:(?:o|\w*(?:order|payment))\.status\}|listedStatus\()/i,
    // t('status_signing_stopped'): one of the readings the status does not hold, picked by hand.
    /['"`]status_(?:signing_stopped|bank_confirming|outcome_unknown|awaiting_second_signer_here|not_found_at_bank)['"`]/,
  ],
  sanctioned: ['components/payments/payment-order-status.ts'],
  allowed: {
    'components/payments/BankIdSigningFlow.tsx':
      "The result of one signing, listed from the signing's own answer (SigningView.orders): it says outcome_unknown, not_found_at_bank and where the second signature is given per signing, and has no stopped signing to read.",
    'components/salary/TaxPaymentPanel.tsx':
      "The tax payment of a run, from the run's own route: it says whether the payment is signed and whether the bank finds it, and carries none of the other readings.",
  },
}
