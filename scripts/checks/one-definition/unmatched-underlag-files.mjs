export default {
  rule: 'unmatched-underlag-files',
  says: "A file an underlag run found no verifikat for is stored with one label: the verifikat's number, its supplier invoice, or that the provider names none. From Fortnox its date is the first day of the financial year, never the verifikat's own date.",
  home: 'src/lib/providers/underlag-unmatched.ts: unmatchedUnderlagFiles, unresolvedUnderlagLabel',
  why: "The import page and the migration tool both name these files, and a reader of its own would print the stored label as a verifikat number and the year's first day as its date.",
  match: [/\(unresolved\)/, /\(supplier invoice /],
  sanctioned: ['lib/providers/underlag-unmatched.ts'],
}
