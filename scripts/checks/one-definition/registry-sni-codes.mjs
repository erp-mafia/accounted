export default {
  rule: 'registry-sni-codes',
  says: "A company's SNI codes from the register are its SNI 2025 codes in rank order, the SNI 2007 codes only when it has none.",
  home: 'src/extensions/general/tic/lib/sni-codes.ts: currentSniCodes',
  why: 'Two mappers each read only the SNI 2007 entries of the Lens document, so a company that changed its codes after SNI 2025 replaced SNI 2007 was shown its old ones.',
  match: [/\bsni_20\d\d(Code|Name)\b/],
  sanctioned: ['extensions/general/tic/lib/sni-codes.ts', 'extensions/general/tic/lib/tic-types.ts'],
}
