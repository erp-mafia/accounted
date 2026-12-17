export default {
  rule: 'declaration-tie',
  says: "Whether the result or the balance sheet behind an income tax return (INK2R, INK3R, the NE-bilaga) agrees with the books is decided on amounts with their öre, within 2 kr, never on the form's whole kronor: every row drops its own öre.",
  home: 'src/lib/reports/declaration-tie.ts: agreesInBooks, checkBalanceWarning, checkResultWarning',
  why: 'INK2, INK3 and the comparison after the bokslut each held the sum of the filed rows against the books, so the SRU file of a year that ties to the öre was refused once a few cost rows had öre.',
  match: [
    // const ROUNDING_TOLERANCE_KR = 2: a slack of its own.
    /\bconst\s+(?:ROUNDING_)?TOLERANCE_KR\s*=/,
    // Math.abs(bookedResult - declaredResult) > ...: a result held against the books by hand.
    /Math\.abs\([^;]*\b(?:aretsResultat|bookedResult|booksResult|declaredResult)\b[^;]*\)\s*[<>]/,
    // Math.abs(totalAssets - adjustedEquityLiabilities): the two sides held together by hand.
    /Math\.abs\([^;]*\btotalAssets\b[^;]*[eE]quityLiabilities\b/,
    // agreesInBooks(ne.rutor.R11, booked), resultWithOre: ink2r['7450']: filed rows, each without its öre.
    /(?:\b(?:agreesInBooks|checkBalanceWarning|checkResultWarning)\(|WithOre\s*[=:])[^;]*(?:\brutor\.|\bink2r\[)/,
    // The warnings written again.
    /Balansräkningen är inte i balans/,
    /stämmer inte med det bokförda resultatet/,
  ],
  sanctioned: ['lib/reports/declaration-tie.ts'],
  scan: ['lib/reports/', 'extensions/general/skatteverket/'],
}
