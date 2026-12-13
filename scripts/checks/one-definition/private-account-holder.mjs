export default {
  rule: 'private-account-holder',
  says: "On a private bank agreement of a company whose organisationsnummer is its owner's personnummer, the person the bank waits for is that owner, read in one place: the bank feed's way, and the way a payment through a self-hosted connector key decides it from the number, as the service does.",
  home: 'src/lib/bank-feed/private-account-holder.ts: privateAccountHolder, accountOwnerKey, certainOwnerNumber, likelyOwnerNumber, typedOwnerNumber',
  why: 'Bank reading named the owner while a payment through a self-hosted connector key named whoever prepared it, which the connector service refuses, and the payment failed for good.',
  match: [/normalizeSignerPersonalNumber\([^)]*[oO]rg/],
  sanctioned: ['lib/bank-feed/private-account-holder.ts'],
}
