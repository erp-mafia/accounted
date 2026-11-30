export default {
  rule: 'known-payment',
  says: 'A payment the company already knows it must make is a forecast flow going out, of kind known, at an amount that is not an estimate: Hem\'s line of what is left after the known payments, and anything else that lists them, asks isKnownPayment.',
  home: 'src/lib/forecast/known-left.ts: isKnownPayment',
  why: 'A calculated draft salary run is a known flow with an estimated amount, and a declared AGI not yet filed is derived with a settled one: a filter on kind alone or on estimate alone counts a different set of payments than the line beside it.',
  match: [
    // flow.kind === 'known' && !flow.estimate, in either order.
    /\.kind\s*===\s*'known'\s*&&\s*!\s*[\w.?]+\.estimate\b/,
    /!\s*[\w.?]+\.estimate\s*&&\s*[\w.?]+\.kind\s*===\s*'known'/,
    // flow.direction === 'out' && flow.kind === 'known'
    /\.direction\s*===\s*'out'\s*&&\s*[\w.?]+\.kind\s*===\s*'known'/,
  ],
  sanctioned: ['lib/forecast/known-left.ts'],
}
