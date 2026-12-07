export default {
  rule: 'customer-peppol-recipient',
  says: "An e-invoice goes to the customer's own Peppol id (customers.peppol_id) when the card holds one, else to scheme 0007 and the buyer's org number; a stored id that cannot be read refuses the send instead of falling back.",
  home: 'src/lib/invoices/peppol-identifiers.ts: buyerPeppolParticipant',
  why: 'The buyer EndpointID, the recipient lookup and the delivery each read the recipient: a copy that hardcodes 0007 sends to the org number while the document names the GLN, and a buyer with several units then receives at the wrong one.',
  match: [
    // A recipient hardcoded to scheme 0007 with a computed identifier (a
    // literal one is a documentation example).
    /\brecipient:\s*\{\s*scheme:\s*['"]0007['"]\s*,\s*identifier:\s*[^'"\s]/,
    // The stored id taken apart by hand instead of parseCustomerPeppolId.
    /\bpeppol_id\b[^\n]*\.split\(\s*['"]:['"]/,
    // The recipient written out for a person (a send confirm) from the
    // customer's org number instead of buyerPeppolRecipientLabel: the confirm
    // then names 0007 while the e-invoice goes to the card's own id.
    /`0007:\$\{[^`]*[cC]ustomer/,
  ],
  sanctioned: ['lib/invoices/peppol-identifiers.ts'],
}
