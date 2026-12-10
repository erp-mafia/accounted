export default {
  rule: 'balance-file-equity-tie',
  says: "A stated movement of a comparison year read from an SIE balance file counts only when its post's stated rows, in whole kronor, sum to less than a krona from what the file does not show of the post's change, to the öre (unexplained_exact): statedEquityRowsTie decides it for the specification, the narrative save and the editor.",
  home: 'src/lib/bokslut/arsredovisning/balance-file-equity.ts: statedEquityRowsTie',
  why: 'The specification applies the rows, the save refuses rows that do not tie and the editor holds back its save on the same rule: a second comparison, against the rounded amount, the closing balance or with another tolerance, would store rows the specification then leaves out.',
  match: [
    // The rows' sum compared by hand.
    /statedEquityRowsSum\([^)]*\)\s*[!=]==|[!=]==\s*statedEquityRowsSum\(/,
    // A sum compared with a post's unexplained amount (balance_file.posts),
    // not a test of the amount against zero.
    /[!=]==\s*[\w.?]+\.unexplained(?:_exact)?\b|\.unexplained(?:_exact)?\s*[!=]==(?!\s*(?:0|null|undefined)\b)/,
    // The tolerance worked out by hand.
    /Math\.abs\([^;]*\.unexplained/,
  ],
  sanctioned: ['lib/bokslut/arsredovisning/balance-file-equity.ts'],
  scan: ['lib/bokslut/', 'components/bokslut/', 'app/(dashboard)/bookkeeping/year-end/', 'app/api/', 'extensions/general/mcp-server/'],
}
