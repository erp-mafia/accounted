export default {
  rule: 'registered-form-income-return',
  says: "The register's legal form is read for an INK2, INK3 or NE only from a snapshot of the company (its number, or a number-less lookup on an organisationsnummer) whose form fits the number; it stops the return only when both forms have a profile and their returns differ, and a form Accounted does not book for yet, or one with no return here, only leads the warnings.",
  home: 'src/lib/company/registered-form.ts: registeredFormNotice, readRegisteredFormNotice',
  why: 'An ideell förening set up as an aktiebolag got an INK2 and a handelsbolag set up as one no word at all, while older registry snapshots can describe another entity, so a check that skips the number would stop a real aktiebolag.',
  match: [
    // A registry form turned into a return by hand.
    /(?:filesIncomeReturn|usesInk2)\(\s*map(?:Setup)?EntityType\(/,
  ],
  sanctioned: ['lib/company/registered-form.ts'],
}
