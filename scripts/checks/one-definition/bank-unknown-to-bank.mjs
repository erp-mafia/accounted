export default {
  rule: 'bank-unknown-to-bank',
  says: "Connect's not-found answer to a read counts as the bank not knowing the consent or an account only with a code from the provider's answer, not one Connect filled in, read by one predicate.",
  home: 'src/lib/bank-feed/connect.ts: isUnknownToBank',
  why: "Connect gives every 404 on a read the same not-found code, a provider gateway's included, so a door reading the code alone would ask people to renew healthy connections, while the sync read the bank's real answer as a passing failure for days.",
  match: [/\bBANK_FEED_NOT_FOUND\b/],
  sanctioned: ['lib/bank-feed/connect.ts'],
  allowed: {
    'lib/bank-feed/service.ts': 'The consent flow and the end of a removed consent read the code on their own calls: a consent that changed under an attempt in progress, a bank the details read does not know, and a consent with nothing left to end. None of them is a read of a live connection.',
  },
}
