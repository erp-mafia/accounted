export default {
  rule: 'deferred-tax-closing-deficit',
  says: 'The underskott the K3 deferred tax recognises is the one the year-end close leaves: the bolagsskatt computation with the balansdag revaluation the close posts after the deferred tax step, while it is pending.',
  home: 'src/lib/bokslut/dispositions-proposal-builder.ts: closingDeficitAfterClose',
  why: 'The deferred tax step posted with the underskott before the close and the K3 årsredovisning read it after, so the balansdag revaluation in between made a closed year with a recognised loss and foreign-currency balances differ from what was posted.',
  match: [/\bclosingDeficitOf\(/],
  sanctioned: ['lib/bokslut/dispositions-proposal-builder.ts', 'lib/bokslut/tax-provision/deferred-tax-service.ts'],
}
