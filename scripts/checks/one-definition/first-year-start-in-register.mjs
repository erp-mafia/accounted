export default {
  rule: 'first-year-start-in-register',
  says: "The start of a company's first räkenskapsår is held against Bolagsverket in one place: the registered annual report for the year decides, else the registration day when it falls inside the year.",
  home: 'src/lib/company/first-year-start.ts: firstYearStartDifference, readFirstYearStartDifference',
  why: 'An import kept the previous program\'s 1 January, the year was closed, and the start could then not be moved to the registered day.',
  match: [
    // The registration day compared with a year's start by hand.
    /registration_?[dD]ate\w*\s*[<>]=?\s*[\w.]*period_?[sS]tart/,
    /period_?[sS]tart\w*\s*[<>]=?\s*[\w.]*registration_?[dD]ate/,
    // The registered annual reports read out of the snapshot.
    /tic_snapshot->financialReports/,
  ],
  sanctioned: ['lib/company/first-year-start.ts'],
  allowed: {
    'lib/core/bookkeeping/year-still-worked-on.ts': 'whether an annual report is registered for the year or a later one, so that the year is finished: no registered start is read.',
  },
}
