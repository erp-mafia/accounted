export default {
  rule: 'dividend-payouts-awaiting-recipients',
  says: 'Which dividend in the register a posted 2898 payout pays, alone or with other transfers adding up to its amount, and so which payouts still lack recipients, is one matching: KU31, K10 and the payout step all read it.',
  home: 'src/lib/bolaget/capital/dividends.ts: matchLedgerPayouts, read through payoutsAwaitingRecipients, payoutsNotCountedAsReceived and dividendPayoutCandidates',
  why: 'K10 read the raw list of unlinked 2898 payouts and the payout step matched one payout of the whole amount, while KU31 matched transfers that add up to a dividend: a dividend paid with a transfer to each holder held back the K10 PDF and SRU file, and the payout step offered to pay it again.',
  match: [
    // The raw unlinked list read as "payouts without recipients".
    /\blistLedgerDividendPayouts\(/,
  ],
  sanctioned: ['lib/bolaget/capital/dividends.ts'],
}
