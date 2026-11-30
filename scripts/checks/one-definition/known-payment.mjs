export default {
  rule: 'known-payment',
  says: 'A payment the company already knows it must make is a forecast flow going out, of kind known, at an amount that is not an estimate, so the VAT of a period that has ended counts, filed or not, and the running period does not: Hem\'s line of what is left after the known payments, and anything else that lists them, asks isKnownPayment.',
  home: 'src/lib/forecast/known-left.ts: isKnownPayment',
  why: 'A calculated draft salary run is a known flow with an estimated amount, and an ended VAT period is owed at its books before it is filed while the running one is the books so far: a filter on kind alone, on estimate alone or on whether a declaration is filed counts a different set of payments than the line beside it.',
  match: [
    // flow.kind === 'known' && !flow.estimate, in either order.
    /\.kind\s*===\s*'known'\s*&&\s*!\s*[\w.?]+\.estimate\b/,
    /!\s*[\w.?]+\.estimate\s*&&\s*[\w.?]+\.kind\s*===\s*'known'/,
    // flow.direction === 'out' && flow.kind === 'known'
    /\.direction\s*===\s*'out'\s*&&\s*[\w.?]+\.kind\s*===\s*'known'/,
  ],
  sanctioned: ['lib/forecast/known-left.ts'],
}
