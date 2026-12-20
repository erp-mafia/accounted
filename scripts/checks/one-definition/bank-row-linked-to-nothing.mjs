export default {
  rule: 'bank-row-linked-to-nothing',
  says: 'A bank row may be set aside in bulk only while it is open work, never triaged and linked to nothing (no pointer, invoice, underlag, receipt, proposed match, voucher link or payment row); a door that sets rows aside asks findUnlinkedOpenRows and writes through ignoreUnlinkedOpenRows.',
  home: 'src/lib/transactions/unlinked-open-rows.ts: findUnlinkedOpenRows, ignoreUnlinkedOpenRows',
  why: 'The previous-system mark and the Inkorg start step set aside the same kind of rows; a second list of what links a row would let one door ignore a row the other keeps.',
  match: [/\[\s*'transaction_voucher_links',\s*'invoice_payments',\s*'supplier_invoice_payments'/],
  sanctioned: ['lib/transactions/unlinked-open-rows.ts'],
  allowed: {},
}
