export default {
  rule: 'sie-class-9-kept',
  says: 'BAS class 9 is internal accounting, read with isBasInternalAccount; an SIE import keeps the accounts mapped to it as the source booked them, without an opening balance, and a part of its class 9 only when that part nets to zero or to what the whole does; else they go to 2999.',
  home: 'src/lib/import/sie-class9.ts: class9KeepRefusal',
  why: 'The mapping suggestion and the declaration check each had their own class 9 pattern, and whether a year may keep class 9 is asked by the suggestion, the mapping step and the submit check.',
  match: [/\/\^9\\d\{3\}\$?\//],
  sanctioned: ['lib/bookkeeping/result-account-ranges.ts'],
}
