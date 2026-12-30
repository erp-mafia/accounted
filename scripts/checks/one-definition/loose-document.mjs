export default {
  rule: 'loose-document',
  says: 'An archived document can go on a verifikat as it is when it is on no verifikat, is the current version, was not made by Accounted itself, is not the PDF of an invoice the company issued (issuedInvoiceCopiesAmong), and no bank row, supplier invoice, utlägg, spend expense, open expense report, signed stock count, handled inbox item or proposal waiting for approval holds it.',
  home: 'src/lib/arkiv/documents/loose-documents.ts: readLooseDocumentIds',
  why: 'A link is permanent. A list that forgot one of the holders would offer the underlag of a purchase not booked yet, and the verifikat that later books it would lack it.',
  match: [
    // The holders of a list of documents, read by hand.
    /\.from\('(?:supplier_invoices|expense_claims)'\)\.select\('document_id'\).*\.in\('document_id'/,
  ],
  sanctioned: ['lib/arkiv/documents/loose-documents.ts'],
  allowed: {
    'lib/operations/inbox-restore.ts': 'names which record took the document of a removed inbox item, to refuse putting the item back.',
  },
}
