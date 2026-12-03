export default {
  rule: 'strong-verifikat-proposal',
  says: 'A verifikat proposal is picked for the person, and confirmed with the ready-made matches, at one confidence bar.',
  home: 'src/lib/reconciliation/match-strength.ts: isStrongMatch',
  why: 'The single-row matcher and the verifikat picker each wrote 0.85 by hand; a bulk confirm with a number of its own offers other proposals than the row picks.',
  match: [/confidence\b[^\n]*>=\s*0\.85\b/],
  sanctioned: ['lib/reconciliation/match-strength.ts'],
  allowed: {
    'lib/invoices/supplier-invoice-ingest-matcher.ts': 'the supplier invoice matcher\'s own strong band, on the invoice matching scale, not a verifikat proposal',
  },
}
