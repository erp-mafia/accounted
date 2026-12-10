export default {
  rule: 'approval-cannot-be-undone',
  says: 'Whether approving a proposal cannot be taken back, and so gets the second press, the typed confirmation and the "Kan inte ångras" chip, is asked of cannotBeUndone (approvalConsequence); a proposal that books is approved on one press.',
  home: 'src/lib/pending-operations/risk-tiers.ts: approvalConsequence, cannotBeUndone',
  why: 'Every high-risk proposal was gated as irreversible by its tier, so a verifikat that is corrected with rättelse or storno got the same red second press as an invoice sent to a customer, on a large share of all proposals.',
  match: [
    // A second press, a typed confirmation or an irreversibility label decided by the tier.
    /(?:_armed|requiresTextConfirm|useSecondPress)[^\n]{0,60}risk_?[lL]evel\s*[!=]==\s*['"]high['"]/,
    /risk_?[lL]evel\s*[!=]==\s*['"]high['"][^\n]{0,60}(?:_armed|requiresTextConfirm|approve_irreversible|badge_high_risk)/,
  ],
  sanctioned: ['lib/pending-operations/risk-tiers.ts'],
}
