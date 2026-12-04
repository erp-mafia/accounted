export default {
  rule: 'company-peppol-sender',
  says: "A company sends e-invoices as scheme 0007 and its organisationsnummer, or, when that number is the owner's personnummer (enskild firma), as scheme 0088 and its own GLN; without a GLN such a company cannot send.",
  home: 'src/lib/invoices/peppol-identifiers.ts: peppolSenderParticipant',
  why: "The seller's EndpointID, the access point's sender and the access request each decide who the company is on the network: a copy that hardcodes 0007 sends a sole trader as its personnummer, which DIGG advises against, while the document names the GLN.",
  match: [
    // A sender hardcoded to scheme 0007 with a computed identifier (a literal
    // one is a documentation example).
    /\bsender:\s*\{\s*scheme:\s*['"]0007['"]\s*,\s*identifier:\s*[^'"\s]/,
    // The stored GLN read by hand instead of through the sender rule.
    /\bpeppol_gln\b[^\n]*\?\s*\{\s*scheme:/,
  ],
  sanctioned: ['lib/invoices/peppol-identifiers.ts'],
}
