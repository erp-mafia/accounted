export default {
  rule: 'bulk-approval-eligibility',
  says: 'Which waiting proposals may be approved together (pending, every required field there, an open period, and high risk only in a group one acknowledgment covers) is asked of isBulkSelectable.',
  home: 'src/components/pending-operations/bulk/bulk-model.ts: isBulkSelectable',
  why: 'Att godkänna and the Inkorg both approve several proposals at once; a second copy of the rule would let one list take a proposal the other leaves to be reviewed on its own.',
  match: [
    // A high-risk proposal let into a bulk by its shared-acknowledgment group, written again.
    /risk_?[lL]evel\s*===\s*['"]high['"]\s*&&\s*sharedAcknowledgmentGroup\(/,
  ],
  sanctioned: ['components/pending-operations/bulk/bulk-model.ts'],
}
