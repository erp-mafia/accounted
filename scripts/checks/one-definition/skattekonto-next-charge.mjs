export default {
  rule: 'skattekonto-next-charge',
  says: 'The next day Skatteverket draws money from the skattekonto is the first due day from today on whose kommande rows together take money out; a day that sums to money back is no charge.',
  home: 'src/lib/skatteverket/skattekonto-next-charge.ts: nextSkattekontoCharge',
  why: 'Hem and the Skattekonto page each took the first due day and dropped the sign of its sum, so a company about to get money back was told to pay the same amount in.',
  match: [
    // The first due day picked by hand.
    /\.map\(dueOf\)\.sort\(\)\[0\]/,
    // The sign of a sum of Skatteverket's amounts dropped.
    /Math\.abs\(.*\bsum \+ Number\(\w+\.belopp_skatteverket\)/,
  ],
  sanctioned: ['lib/skatteverket/skattekonto-next-charge.ts'],
}
