export default {
  rule: 'bank-twin-row-account',
  says: "A reconnect twin's booked row counts on the bank account its verifikat books it on (a line on that account's ledger, none on the twin's), from that account's first row on, unless a verifikat that books it also books a row of that account.",
  home: 'supabase/migrations/20261208204700_bank_reconciliation_counts_twin_booked_rows.sql: public.bank_account_twin_rows, read by get_bank_reconciliation_facts and get_bank_reconciliation_items',
  why: "The reconciliation read a bank account's rows by its own cash account id, so after a reconnect the first connection's booked rows were counted nowhere and their verifikat showed as missing on the bank.",
  match: [
    // The rule called by hand instead of through the reads that apply it.
    /['"`]bank_account_twin_rows['"`]/,
  ],
}
