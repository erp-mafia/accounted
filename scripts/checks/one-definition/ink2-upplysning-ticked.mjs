export default {
  rule: 'ink2-upplysning-ticked',
  says: 'An answered upplysning om årsredovisningen ticks one box of its pair on INK2S, 8040 (ja) or 8041 (nej) and 8044 (ja) or 8045 (nej); an unanswered one ticks neither.',
  home: 'src/lib/reports/ink2/upplysning-boxes.ts: upplysningarTicked',
  why: 'The SRU file chose the boxes itself and the Granska step showed none of them, so the person reviewing the return could not see two answers it files.',
  match: [/\?\s*['"]804[0145]['"]\s*:\s*['"]804[0145]['"]/],
  sanctioned: ['lib/reports/ink2/upplysning-boxes.ts'],
}
