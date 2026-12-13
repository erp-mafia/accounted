export default {
  rule: 'paid-beyond-share',
  says: 'An invoice is paid beyond its share on a day when what is left of it lies on the other side of zero from its share, both signed like the invoice: nothing is owed on it, so the kontantmetod year end carries none of it.',
  home: 'src/lib/core/bookkeeping/kontantmetod-cutoff.ts: isPaidBeyondShare',
  why: 'The year-end carry left out a customer invoice paid beyond its share but not a supplier invoice, so payment rows for twice its amount would have carried its cost and moms a second time.',
  match: [
    // Math.sign(outstandingOwn) !== Math.sign(customerShareOwn), either way round.
    /Math\.sign\([^)]*[oO]utstanding\w*\)\s*!==?\s*Math\.sign\(/,
    /Math\.sign\([^)]*\)\s*!==?\s*Math\.sign\([^)]*[oO]utstanding\w*\)/,
    // outstandingOwn * shareOwn < 0
    /[oO]utstanding\w*\s*\*\s*\w*(?:[sS]hare|[tT]otal)\w*\s*<\s*0\b/,
  ],
  sanctioned: ['lib/core/bookkeeping/kontantmetod-cutoff.ts'],
}
