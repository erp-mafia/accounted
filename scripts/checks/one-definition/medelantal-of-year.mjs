export default {
  rule: 'medelantal-of-year',
  says: "A räkenskapsår has one medelantal anställda, null while Accounted does not know it: the figure typed on its årsredovisning, else the average of the employees in Löner. The report reads it once per year, and the note, the iXBRL document and the size limits take it from there.",
  home: 'src/lib/salary/medelantal.ts: medelantalOfYear (read into the report by build-data.ts as statements.medelantal)',
  why: 'The note, the size limits and the iXBRL document each worked it out, and only the note told an unknown figure from 0: the document filed 0 beside a note that said the figure was missing.',
  match: [
    // The average, or the typed figure, read for a use of its own.
    /\bcomputeMedelantalAnstallda\s*\(/,
    /\bgetMedelantalOverride\s*\(/,
    // No typed figure taken as 0.
    /medelantal_anstallda_override\s*(\?\?|\|\|)\s*0\b/,
  ],
  sanctioned: [
    'lib/salary/medelantal.ts',
    'lib/bokslut/arsredovisning/build-data.ts',
    'lib/bokslut/arsredovisning/narrative-service.ts',
  ],
}
