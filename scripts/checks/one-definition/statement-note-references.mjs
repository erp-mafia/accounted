export default {
  rule: 'statement-note-references',
  says: 'Each line of the resultaträkning and balansräkning names the notes about it by their final numbers, in the Not column of the K2 PDF, the K3 PDF and the iXBRL document alike: one table of which note stands on which line, medelantal anställda at Personalkostnader or else the first rörelsekostnad printed.',
  home: 'src/lib/bokslut/arsredovisning/note-references.ts: statementNoteReferences',
  why: 'The statements had no note references at all, and three renderings (two PDFs and the iXBRL document) would each have had to find the notes of a line again, with numbers that move whenever a note is added or left out.',
  match: [
    // A link to a note heading built by hand: the Not column's cell is noteCell.
    /#not-\$\{/,
    // A hand-built map of note references.
    /\bnoteReferences\s*[:=]\s*\{/,
    // The medelantal note placed at a line by hand.
    /['"]Personalkostnader['"].*[Mm]edelantal|[Mm]edelantal.*['"]Personalkostnader['"]/,
  ],
  sanctioned: ['lib/bokslut/arsredovisning/note-references.ts', 'lib/bokslut/ixbrl/document/layout.ts'],
  scan: ['lib/bokslut/', 'components/bokslut/'],
}
