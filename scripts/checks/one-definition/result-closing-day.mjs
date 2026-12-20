export default {
  rule: 'result-closing-day',
  says: "A year's resultatavslut is dated on its last day, and in a year ending 29 February also on the 28th, where a source system that ends every year on 28 February dates it.",
  home: 'src/lib/bookkeeping/result-closing-day.ts: isResultClosingDay (in the database: result_closing_entry_ids)',
  why: 'The SIE export looked for the closing on the last day alone, so a leap year closed on 28 February was written with 0 kr on every result account, while the next year\'s file said what they held.',
  match: [
    // entries.some((e) => e.entry_date === period.period_end)
    /\bentry_date\s*===?\s*[\w.!?]*\b(?:period_end|periodEnd|yearEnd|fiscalYearEnd)\b/,
  ],
  sanctioned: ['lib/bookkeeping/result-closing-day.ts'],
}
