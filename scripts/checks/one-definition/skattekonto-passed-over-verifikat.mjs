export default {
  rule: 'skattekonto-passed-over-verifikat',
  says: 'Verifikat of one amount belong to their skattekonto rows in date order: a match is in doubt while an earlier verifikat of the amount that may hold the row is open or went to a later row. Without a named month that reaches 62 days before the row.',
  home: 'src/lib/reconciliation/skattekonto-ledger-plan.ts: isPassedOver, earliestVerifikatDate',
  why: 'The reconciliation knew it and the proposal the sync stores did not, so with equal amounts a row naming one month was offered the next month\'s verifikat.',
  match: [
    // The reach written again, or its own copy of the constant.
    /addDays(?:Iso)?\([^()]*,\s*-\s*62\s*\)/,
    /\bMAX_DAYS_VERIFIKAT_BEFORE_ROWS\b/,
  ],
  sanctioned: ['lib/reconciliation/skattekonto-ledger-plan.ts'],
}
