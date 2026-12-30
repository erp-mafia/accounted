export default {
  rule: 'credited-ore-rounding',
  says: 'The öresavrundning of an invoice credited in parts is taken back once, by the credit note that settles the rest of it (less than a krona is left to credit or to pay) and as far as the books still hold it; every other part credits its exact amounts. The credit note of the whole of a paid invoice takes back what the books hold of it by the same rule, when that is what its payments say was paid.',
  home: 'src/lib/invoices/partial-credit.ts: creditedOreRounding',
  why: 'Partial credit refused every invoice with öresavrundning, because nothing said which credit note takes the rounding back; two answers would credit it twice or leave it on 1510.',
  match: [
    // credited_ore_rounding: a figure worked out at a door, not a copy of the stored column.
    /\bcredited_ore_rounding:\s*(?:-?\d|roundOre\(|creditedAmount\(|[\w.]*[dD]elta\b)/,
    // roundOre(total - credited) < 1: the last of the invoice, decided by hand.
    /roundOre\([^;]*\btotal\b[^;]*-\s*credited\w*\)\s*(?:<|>=)\s*1\b/,
  ],
  sanctioned: ['lib/invoices/partial-credit.ts'],
}
