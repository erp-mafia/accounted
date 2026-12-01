export default {
  rule: 'supplier-invoice-left-to-handle',
  says: 'Which supplier invoices are settled, and so no longer left to handle, has one answer: SETTLED_SUPPLIER_INVOICE_STATUSES (paid, credited, reversed). The Att hantera view (isOutstandingInList), its count and GET /api/supplier-invoices?status=unsettled all read that set.',
  home: 'src/lib/supplier-invoices/stages.ts: SETTLED_SUPPLIER_INVOICE_STATUSES',
  why: 'The list opens on Att hantera and paints it from the status=unsettled read before the whole register lands, so a settled set written again by hand, one that forgets reversed, would show rows that vanish a second later and a count that disagrees with its rows.',
  match: [
    // ['paid', 'credited', 'reversed'] in any order: the settled set spelled out.
    /\[\s*(['"])(?:paid|credited|reversed)\1\s*,\s*(['"])(?:paid|credited|reversed)\2\s*,\s*(['"])(?:paid|credited|reversed)\3\s*\]/,
    // '(paid,credited,reversed)' in any order: the PostgREST filter spelled out.
    /\(\s*(?:paid|credited|reversed)\s*,\s*(?:paid|credited|reversed)\s*,\s*(?:paid|credited|reversed)\s*\)/,
  ],
  sanctioned: ['lib/supplier-invoices/stages.ts'],
  allowed: {
    'lib/invoices/settle-supplier-payment.ts':
      'The invoicing block does not depend on supplier-invoices (lib/modules/manifest.ts), so its refusal names the same set itself; it goes once the set moves to the ledger kernel.',
  },
}
