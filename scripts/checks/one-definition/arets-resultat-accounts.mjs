export default {
  rule: 'arets-resultat-accounts',
  says: "The forms' own årets resultat accounts are the closing accounts of the forms that move the year's result to a priorYearCarry (2099, and 2069 for an ideell förening): they hold only the year's result, which the year-end closing books there.",
  home: 'src/lib/company/entity-type.ts: ARETS_RESULTAT_ACCOUNTS',
  why: 'The year-end readiness check picked the accounts out of the form profiles by hand, while the manual payment counter-account rule had no such list and offered 2099 Årets resultat as an account to pay against.',
  match: [
    // The forms with a carry, picked out by hand.
    /\.filter\(\s*\(?\s*\w+\s*\)?\s*=>\s*!?\s*\w+\.priorYearCarry\b/,
    // The two accounts listed by hand.
    /['"]2099['"]\s*,\s*['"]2069['"]|['"]2069['"]\s*,\s*['"]2099['"]/,
  ],
  sanctioned: ['lib/company/entity-type.ts'],
}
