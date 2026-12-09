export default {
  rule: 'bank-twin-row-account',
  says: "A reconnect twin's booked row that is not ignored counts on the bank account its verifikat book it on (each with a line on that account's ledger and none on the twin's), unless a verifikat that books it also books a row of that account itself or of another twin, and not while that account holds an open row of its amount within three days (its possible copy): one bank movement counts once.",
  home: 'supabase/migrations/20261209224742_bank_reconciliation_counts_twin_booked_rows.sql: public.bank_account_twin_rows, read by get_bank_reconciliation_facts, get_bank_reconciliation_items and get_bank_balance_facts',
  why: "The reconciliation read a bank account's rows by its own cash account id, so after a reconnect the other connection's booked rows were counted nowhere and their verifikat showed as missing on the bank.",
  match: [
    // The rule called by hand instead of through the reads that apply it.
    /['"`]bank_account_twin_rows['"`]/,
  ],
}
