export default {
  rule: 'skattekonto-decided-charges',
  says: 'Which of Skatteverket\'s kommande skattekonto rows make up a kvarskatt (the slutlig skatt and the rows registered with it, by förfallodag and ränteberäkningsdag) and which name debiterad preliminärskatt is read in one place.',
  home: 'src/lib/tax/skattekonto-decided-charges.ts: skattekontoDecidedCharges, namesPreliminaryTax',
  why: 'The cash forecast recognised preliminärskatt by its own text test while the deadlines read none of these rows, so a kvarskatt existed only if someone typed the notice (DEADLINES-02).',
  match: [
    // A text test for the slutlig skatt or the preliminärskatt written again.
    /\/slutlig skatt\/i/,
    /\/preliminärskatt\/i/,
  ],
  sanctioned: ['lib/tax/skattekonto-decided-charges.ts'],
}
