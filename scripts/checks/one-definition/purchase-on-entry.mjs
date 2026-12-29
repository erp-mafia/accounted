export default {
  rule: 'purchase-on-entry',
  says: "Whether an open document's purchase is booked already on a verifikat nothing in the Inkorg ties it to has one answer: the one posted purchase verifikat whose text names the document's number, with its amount or seller, or that names the seller and credits the same total within a week of the document. A person confirms it.",
  home: 'src/lib/inkorg/purchase-on-entry.ts: findPurchaseOnEntry (the read: src/lib/operations/inbox-purchase-on-entry.ts)',
  why: "A receipt booked by hand or by a card service was asked about as a new purchase, and answering booked it twice; a second reading with a wider window would call last month's subscription receipt this month's booking.",
  match: [
    // A verifikat's lines searched by text from the inbox: the number looked up by hand.
    /\.(?:ilike|filter|regexIMatch)\(\s*['"`][\w.]*line_description['"`]/,
  ],
  sanctioned: ['lib/operations/inbox-purchase-on-entry.ts'],
  scan: ['lib/inkorg/', 'lib/documents/', 'lib/operations/', 'extensions/general/invoice-inbox/', 'components/inkorg/'],
}
