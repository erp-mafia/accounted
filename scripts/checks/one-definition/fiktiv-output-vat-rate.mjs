export default {
  rule: 'fiktiv-output-vat-rate',
  says: 'A fiktiv-moms output account is for one rate: 2614, 2624 and 2634 (omvänd betalningsskyldighet) and 2615, 2625 and 2635 (import) are 25, 12 and 6 %.',
  home: 'src/lib/vat/moms-box-mapping.ts: fiktivOutputVatRate',
  why: 'The rate lived in two private maps of the reverse-charge basis check while "Spara som mall" had none and read a pair saved without its basis line off the amounts: 2624 came out at 25 %.',
  match: [
    // '2624': 0.12, an output account's rate written by hand.
    /['"]26[123][45]['"]\s*:\s*0?\.(?:25|12|06)\b/,
    // case '2624': return 0.12
    /case\s+['"]26[123][45]['"]\s*:\s*return\s+0?\.(?:25|12|06)\b/,
  ],
  sanctioned: ['lib/vat/moms-box-mapping.ts'],
}
