export default {
  rule: 'dividend-payouts-awaiting-recipients',
  says: 'A posted 2898 payout of a year still lacks its recipients unless a dividend in the register names it or pays it together with other transfers that add up to its amount: KU31 and K10 both get that answer from one reader.',
  home: 'src/lib/bolaget/capital/dividends.ts: payoutsAwaitingRecipients',
  why: 'K10 read the raw list of unlinked 2898 payouts while KU31 matched transfers that add up to a dividend, so a dividend paid with a transfer to each holder held back the K10 PDF and SRU file, and nothing let the payouts be linked.',
  match: [
    // The raw unlinked list read as "payouts without recipients".
    /\blistLedgerDividendPayouts\(/,
  ],
  sanctioned: ['lib/bolaget/capital/dividends.ts'],
}
