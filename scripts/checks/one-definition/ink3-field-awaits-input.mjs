export default {
  rule: 'ink3-field-awaits-input',
  says: 'An INK3 ruta waits for the förening when it needs an amount the books cannot give and its bilaga is filed; the blocker that counts them, the Kontrollera list and the PDF read the same set.',
  home: 'src/lib/reports/ink3/presentation.ts: ink3FieldsAwaitingInput',
  why: "The engine, the PDF and the INK3 page each filtered the fields themselves, so a change to one could leave the blocker's count, the list to fill in and the PDF disagreeing.",
  match: [/needsInput\s*&&[^\n]*(?:blanketter|filed\()/],
  sanctioned: ['lib/reports/ink3/presentation.ts'],
}
