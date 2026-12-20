export default {
  rule: 'employee-needs-tax-table',
  says: "An employee's skatteavdrag is read from a skattetabell, so the table must be on file, for A-skatt from the main income; F-skatt, FA-skatt, an unverified skattsedel, a sidoinkomst and idrottsersättning need none. The jämkning and extra-tax inputs of the employee form show in the same case.",
  home: 'src/lib/salary/tax-table-rule.ts: needsTaxTable',
  why: 'The create schema, the update rules, the calculation, the review and the form each held their own copy, so a kind of pay that needs no table would be let through one door and refused at the next.',
  match: [/a_?skatt['"]?\s*&&\s*!\s*[\w.?]*(is_sidoinkomst|sido)\b/i],
  sanctioned: ['lib/salary/tax-table-rule.ts'],
}
