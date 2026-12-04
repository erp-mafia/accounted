export default {
  rule: 'helarsmoms-after-decided-periods',
  says: 'A helårsmoms period starts after the last period Skatteverket decided on its own inside the räkenskapsår, and only when Skatteverket\'s decision for the period ending with the räkenskapsår equals the books\' net for the months after it; otherwise it is the whole räkenskapsår. resolvePeriodDates places it from the stored decisions, for the declaration, the momsredovisning and every other reader of the period.',
  home: 'src/lib/reports/vat-declaration.ts: resolvePeriodDates (the stored decisions and the placement: src/lib/reports/vat-skatteverket-decisions.ts)',
  why: 'A company that declared quarterly through the räkenskapsår before its helårsmoms began got a helårsmoms period over that whole year, so the momsdeklaration and the momsredovisning counted the quarters already declared a second time.',
  match: [
    // A read or write of the stored decisions outside their module.
    /\.from\(\s*['"`]vat_skatteverket_decisions['"`]\s*\)/,
  ],
  sanctioned: ['lib/reports/vat-skatteverket-decisions.ts'],
}
