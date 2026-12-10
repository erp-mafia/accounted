export default {
  rule: 'agent-approves-payment',
  says: 'Which bank payment orders an agent may approve without a person (to an account paid before, or in to the skattekonto) has one answer: the staging of gnubok_approve_payment_orders and its commit, and the dry run and commit of POST /api/v1/.../payment-orders/approve with an agent connection\'s token, ask agentMayApprove.',
  home: 'src/lib/payments/orders/lifecycle.ts: agentMayApprove',
  why: 'payment_order_payee_check reads an approved order as a person\'s word that the account is right, so a second copy that let one more kind of order through would let an agent make an account nobody checked a known one.',
  match: [
    // payee_check === 'known': which accounts count as paid before, read by hand.
    /payee_check\s*[!=]==?\s*['"]known['"]/,
  ],
  sanctioned: ['lib/payments/orders/lifecycle.ts'],
}
