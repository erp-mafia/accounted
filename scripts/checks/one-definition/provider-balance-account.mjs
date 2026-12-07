export default {
  rule: 'provider-balance-account',
  says: "The Stripe balance books on the cash account marked as Stripe's balance, else on 1686, where the feed creates it; a balance in another currency on the account marked as Stripe's balance in that currency: the feed's accounts, the ledger its rows settle on, the start rule and the backfill's coverage all ask the one reader.",
  home: 'src/lib/cash-accounts/provider-balance.ts: providerBalanceAccount (read: src/lib/cash-accounts/provider-balance-read.ts providerBalanceLedger)',
  why: 'The feed, its start rule and the backfill each named 1686 by hand, so a company that has always kept Stripe on an account of its own had the balance split over two accounts and no way to move it.',
  match: [
    // The default number used as if it were the balance's account.
    /\bSTRIPE_LEDGER_ACCOUNT\b/,
    /\bPROVIDER_BALANCE_DEFAULT_LEDGER\b/,
  ],
  sanctioned: ['lib/cash-accounts/provider-balance.ts', 'lib/cash-accounts/provider-balance-read.ts'],
  allowed: {
    'extensions/general/stripe/lib/transaction-sync.ts': 'Names the default once, and seeds it into the chart only when the balance books on it.',
    'lib/cash-accounts/ledger-change.ts': 'A balance the feed has not created yet starts from the default, where the feed would create it.',
  },
}
