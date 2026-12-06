export default {
  rule: 'bank-balance-distinct-rows',
  says: 'Two bank rows that both carry the balance the bank reports after them, and whose balances differ by an öre or more, are two bookings, never one movement stored twice. A missing balance on either side proves nothing.',
  home: 'src/lib/transactions/booking-duplicate-detection.ts: balancesProveDistinctMovements',
  why: "The booking guard called two rows of one account twins on amount and date alone, although the bank's balances after them differed, and refused real bookings.",
  match: [
    // Two rows' balances compared by hand.
    /\.balance_after\s*[!=]==?\s*[\w$.?]*\.balance_after\b/,
    /equalOre\(.*\.balance_after.*\.balance_after/,
  ],
  sanctioned: ['lib/transactions/booking-duplicate-detection.ts'],
}
