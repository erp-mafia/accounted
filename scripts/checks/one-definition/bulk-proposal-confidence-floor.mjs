export default {
  rule: 'bulk-proposal-confidence-floor',
  says: "Linking a bank account's proposals in bulk takes none below one floor when the caller names no confidence_threshold.",
  home: 'src/lib/reconciliation/match-strength.ts: BULK_PROPOSAL_CONFIDENCE_FLOOR',
  why: 'The bulk link had no floor, so it linked an exact amount 4-5 days off, which the matcher run never links without a tick.',
  match: [/\bconfidence_threshold\s*\?\?\s*0/],
}
