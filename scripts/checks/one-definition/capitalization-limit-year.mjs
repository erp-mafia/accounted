export default {
  rule: 'capitalization-limit-year',
  says: 'Equipment is held against half the prisbasbelopp of the calendar year its räkenskapsår ends in, never of the year of a date on it, and against the lower limit when its dates lie in two räkenskapsår.',
  home: 'src/lib/bookkeeping/capitalization-limit.ts: capitalizationLimit',
  why: 'IL 18 kap. 4 § and 2 kap. 27 §: with the year of the booking date, equipment bought in December and paid in January was booked as a cost against the next year\'s higher limit, without a question.',
  match: [
    /\bgetCapitalizationThreshold\(/,
    // A half worked out beside it.
    /prisbasbelopp\w*(?:\[[^\]]*\])?\s*(?:\/\s*2\b|\*\s*0\.5\b)/i,
  ],
  sanctioned: ['lib/bookkeeping/capitalization-limit.ts'],
  allowed: {
    'lib/salary/sports-compensation.ts': 'what an athlete may be paid without arbetsgivaravgifter: another rule, by the calendar year.',
  },
}
