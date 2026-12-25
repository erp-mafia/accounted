export default {
  rule: 'periodiseringsfond-avsattning-cap',
  says: 'A company deducts at most 25 % of the överskott before the avdrag as avsättning to a periodiseringsfond (IL 30 kap. 5 §), in whole kronor never above it, and one on the books above that is told and holds the tax, 3 kr of rounding aside.',
  home: 'src/lib/reports/ink2/avsattning-cap.ts: exceededAvsattningCap',
  why: 'Only the proposal knew the cap, so an avsättning booked by hand, or booked before the överskott fell, was deducted in full in the tax and in the INK2 without a word.',
  match: [
    // The rate multiplied by hand.
    /\*\s*PFOND_AB_RATE\b/,
    /\bPFOND_AB_RATE\s*\*/,
    // taxableResult * 0.25, overskott * 0.25: a year's result times the rate.
    /\b\w*(?:[oO]verskott|[rR]esult(?:at)?)\w*\)*\s*\*\s*0\.25\b/,
  ],
  sanctioned: ['lib/reports/ink2/avsattning-cap.ts'],
}
