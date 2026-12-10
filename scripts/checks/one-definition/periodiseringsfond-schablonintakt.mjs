export default {
  rule: 'periodiseringsfond-schablonintakt',
  says: 'The schablonintäkt on periodiseringsfonder is the fonder at the start of the year times the closing year\'s rate, times whole months over twelve for a year that is not twelve months (IL 30 kap. 6 a §), in whole kronor with the öre dropped; a year of part months, over 18 months or started before 2019 is not settled.',
  home: 'src/lib/reports/ink2/schablonintakt.ts: schablonintaktForTaxYear',
  why: 'The bokslut multiplied the fonder by the rate on its own: twelve months for an 18-month or a 6-month year, and rounded where the declaration drops the öre, so the bolagsskatt it proposed was not the one INK2S 4.6a gives.',
  match: [
    // wholeMonthsInTaxYear(start, end) outside the home: the rule's gates written again.
    /\bwholeMonthsInTaxYear\(/,
    // Math.max(0, fond.opening_balance) * rate: a fond's opening balance times a rate.
    /\bopening_balance\)?\s*\*\s*[\w.]*[rR]ate\b/,
    // base * options.schablonintaktRate; not 100 * schablonintaktRate, a percentage to show.
    /(?<!\b100)(?<=[\w)\]])\s*\*\s*[\w.]*[sS]chablonint\w*[rR]ate\b/,
    // schablonintaktRate * base, the factors the other way round; not schablonintaktRate * 100.
    /[sS]chablonint\w*[rR]ate\w*\s*\*(?!\s*100\b)\s*[\w(]/,
  ],
  sanctioned: ['lib/reports/ink2/schablonintakt.ts'],
}
