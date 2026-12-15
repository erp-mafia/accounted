export default {
  rule: 'largest-owner-first',
  says: 'Of two owners of one company, the one with the larger capital share holds more; where neither share is known, the one with more shares. The Koncern map draws a company under that owner and shows those owners one by one.',
  home: 'src/lib/commitments/group-map-view.ts: byHolding',
  why: 'The map picked a company\'s main owner and the owners it shows by capital share alone, so where a register lists only share counts it fell back to the names and could hide the largest holder; a second copy of the ranking would let the layout and the grouping disagree about who the largest owner is.',
  match: [
    /\.shares\s*\?\?\s*-1\)\s*-\s*\(\w+\.shares\s*\?\?\s*-1\)/,
  ],
  sanctioned: ['lib/commitments/group-map-view.ts'],
}
