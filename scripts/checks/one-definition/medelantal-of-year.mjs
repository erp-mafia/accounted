export default {
  rule: 'medelantal-of-year',
  says: "A räkenskapsår has one medelantal anställda, null while Accounted does not know it: the figure typed on its årsredovisning, else the one its registered årsredovisning was filed with, else the average of the employees in Löner when its salary runs booked all the year's salaries and it has no board member. The report reads it once per year, and the note, the iXBRL document and the size limits take it from there.",
  home: 'src/lib/salary/medelantal.ts: medelantalOfYear (medelantal-of-year.ts reads what the year has stated and its books, build-data.ts puts it in the report as statements.medelantal)',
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
    'lib/bokslut/arsredovisning/medelantal-of-year.ts',
    'lib/bokslut/arsredovisning/narrative-service.ts',
  ],
}
