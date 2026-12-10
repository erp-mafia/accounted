export default {
  rule: 'slp-pension-accounts',
  says: 'The pension premium accounts are BAS 7410-7419: the base of särskild löneskatt on a supplier invoice line and at year-end, and the premiums the K3 principle for pensions reads.',
  home: 'src/lib/bookkeeping/slp-lines.ts: SLP_PENSION_ACCOUNTS, isSlpPensionAccount',
  why: 'The year-end calculator listed 7410-7419 by hand beside the supplier invoice check, and the K3 principles a third time, so a change to the range would reach one reader and not the others.',
  match: [
    // The range as a regular expression.
    /\/\^741\\d\$\//,
    // The range built from a template.
    /`741\$\{/,
    // The range as a pair of bounds.
    /['"]7410['"]\s*,\s*['"]7419['"]/,
  ],
  sanctioned: ['lib/bookkeeping/slp-lines.ts'],
}
