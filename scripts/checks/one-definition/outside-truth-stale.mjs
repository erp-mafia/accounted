export default {
  rule: 'outside-truth-stale',
  says: "A reconciled account's outside truth (a bank sync, Skatteverket's saldo) is stale when it was never read, is older than STALE_AFTER_DAYS on today's date, or its age cannot be told.",
  home: 'src/lib/reconciliation/outside-truth.ts: isOutsideTruthStale',
  why: "The Hem notice skv_unexplained read the stored skattekonto summary without the reconciliation's staleness check and kept warning about a months-old figure after the syncs had stopped.",
  match: [
    // The age compared with the limit by hand.
    /daysBetweenIso\(.*\)\s*[<>]=?\s*STALE_AFTER_DAYS\b/,
    /STALE_AFTER_DAYS\s*[<>]=?\s*daysBetweenIso\(/,
  ],
  sanctioned: ['lib/reconciliation/outside-truth.ts'],
}
