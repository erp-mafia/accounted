export default {
  rule: 'feed-booking-on-account',
  says: "A verifikat booked from bank or feed rows is, on an account, only their booking when its lines there move exactly the rows it names there, or exactly the mirror of rows it names only on other accounts (a transfer); then it is neither hand-entered coverage of a period nor a samlingsverifikat that holds other rows.",
  home: 'src/lib/bookkeeping/feed-booking-on-account.ts: feedBookingOnAccount',
  why: "The ledger coverage learned that bulk book's own verifikat is not hand-entered coverage, while the booking guard's covering check kept reading a payout booked from its 1930 row as a samlingsverifikat on 1686 and refused the period's fee rows.",
  match: [
    // Reading the booked-from rows per account by hand, either way round.
    /settlement_account\s*===\s*(account|ledger|settlementAccount)\b/,
    /\b(account|ledger|settlementAccount)\s*===\s*\w+\.settlement_account\b/,
    /bank_booking_context\s*(\?\?|\|\|)\s*\[\]/,
  ],
  sanctioned: ['lib/bookkeeping/feed-booking-on-account.ts'],
}
