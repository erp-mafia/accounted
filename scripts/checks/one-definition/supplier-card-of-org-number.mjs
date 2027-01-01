export default {
  rule: 'supplier-card-of-org-number',
  says: 'A new supplier whose org number an active supplier card holds, compared as normalised keys, is refused with that card named, or made with a warning that names it when a second card is meant.',
  home: 'src/lib/suppliers/create-supplier.ts: createSupplier, over src/lib/suppliers/match-supplier.ts: activeSupplierWithOrgNumber',
  why: 'Each door left the rule to a unique index that the database never had, so a supplier got one card for every document it was created from, and the texts of the API promised a 409 that could not come.',
  match: [
    // The refusal or the warning built by hand.
    /[cC]ode: 'SUPPLIER_DUPLICATE_ORG_NUMBER'/,
  ],
  sanctioned: ['lib/suppliers/create-supplier.ts'],
}
