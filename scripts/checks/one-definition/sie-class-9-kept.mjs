export default {
  rule: 'sie-class-9-kept',
  says: 'BAS class 9 is internal accounting, read with isBasInternalAccount; an SIE import keeps the accounts mapped to it only when they net to zero over the fiscal year and hold no opening balance, else they go to 2999.',
  home: 'src/lib/import/sie-class9.ts: class9KeepRefusal',
  why: 'The mapping suggestion and the declaration check each had their own class 9 pattern, and whether a year may keep class 9 is asked by the suggestion, the submit check and the running job.',
  match: [/\/\^9\\d\{3\}\$?\//],
  sanctioned: ['lib/bookkeeping/result-account-ranges.ts'],
}
