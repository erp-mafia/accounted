export default {
  rule: 'stated-overview-years',
  says: 'An earlier year of the flerårsöversikt is stated by hand only where missingOverviewYears has a place for it: one of the two years before the comparison year, each ending the day before the next one starts, never a year with figures in the books.',
  home: 'src/lib/bokslut/arsredovisning/flerarsoversikt-years.ts: missingOverviewYears',
  why: 'The report prints the stated years, the editor offers them and a save is refused by the same walk: a second answer would store a year the report then leaves out, or print one over the books.',
  // A year judged by hand on whether its books give figures.
  match: [/\.has_figures\b/],
  sanctioned: ['lib/bokslut/arsredovisning/flerarsoversikt-years.ts'],
}
