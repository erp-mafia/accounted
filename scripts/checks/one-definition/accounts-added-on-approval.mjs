export default {
  rule: 'accounts-added-on-approval',
  says: 'A proposal may book on a standard BAS account the chart lacks: staging names it in will_activate_accounts, and the approval adds it before it books. It stays in the chart when the booking is then refused, and the answer says so. A number outside the chart and BAS, and a deactivated account, are refused at staging.',
  home: 'src/lib/bookkeeping/accounts-on-approval.ts: accountsOutsideChart (staging), addStagedAccounts (approval)',
  why: 'gnubok_create_voucher staged such an account while the categorize and bulk-book proposals refused it, each door sorting the accounts against the chart and BAS on its own.',
  match: [
    // missing.filter((n) => !getBASReference(n)): the sorting by hand.
    /\b(?:missing|unknown)\w*\.filter\(\s*\(?\w+\)?\s*=>\s*(?:Boolean\(\s*)?!?\s*getBASReference\(/i,
  ],
  sanctioned: ['lib/bookkeeping/accounts-on-approval.ts'],
  allowed: {
    'lib/bookkeeping/account-validation.ts': 'findUnresolvableAccounts: what the engine itself cannot resolve when it books, at every door.',
    'lib/bookkeeping/unusable-accounts.ts': 'words the refusal of accounts a door already found unusable; it decides nothing.',
    'lib/core/bookkeeping/journal-entry-corrections.ts': 'an inline rättelse: its function takes a deactivated account, so only unknown numbers are refused.',
  },
}
