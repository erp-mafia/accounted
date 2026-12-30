export default {
  rule: 'rule-books-on-its-own',
  says: "When a counterpart rule on 'auto' books a bank line without a person is decided in one place: the rule has earned it (its newest decided lines all booked as it proposed) and the line looks like them (counterparty, direction and an amount within the rule's own limit), and only one door books as the rule.",
  home: 'src/lib/rules/autopilot-gate.ts: ruleEarnsAutopilot, lineFitsRule; src/lib/rules/autopilot.ts: autoBookByRule',
  why: 'The rule page offers the switch on the same verdict the bank sync books on; a second threshold would let a rule look earned on one screen and book, or not, on another, and a second door booking as the rule would skip the checks the first one runs.',
  match: [
    // The gate's thresholds restated.
    /\b(?:AUTOPILOT_)?(?:MIN_DECISIONS|AMOUNT_SLACK|AMOUNT_LIMIT_DEFAULT)\s*(?::[^=]*)?=\s*[\d.]/,
    // Booking as the rule's own actor.
    /label:\s*RULE_AUTOPILOT_ACTOR_LABEL/,
  ],
  sanctioned: ['lib/rules/autopilot-gate.ts', 'lib/rules/autopilot.ts'],
}
