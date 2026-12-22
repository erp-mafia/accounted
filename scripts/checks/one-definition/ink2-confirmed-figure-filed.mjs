export default {
  rule: 'ink2-confirmed-figure-filed',
  says: 'A figure the user confirms for the INK2 is in the SRU file once it is confirmed and not 0, on the first page (INK2) only above 0; the Granska step lists the same figures.',
  home: 'src/lib/reports/ink2/confirmed-figures.ts: confirmedFigureFiled',
  why: "The Granska step chose the confirmed figures it lists by its own test beside the SRU file's two, so a figure the file leaves out could still be shown as filed.",
  match: [/\.confirmed\s*!==\s*null\s*&&\s*[\w.]*\.confirmed\s*(?:>|!==)\s*0/],
  sanctioned: ['lib/reports/ink2/confirmed-figures.ts'],
}
