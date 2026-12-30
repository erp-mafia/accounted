export default {
  rule: 'inbox-paying-account',
  says: 'An inbox document is not booked with the account that paid it as what was bought: a person\'s, a card\'s or a cash account on both sides with nothing else left but moms and öresutjämning is refused, and a private part beside a cost is not.',
  home: 'src/lib/operations/inbox-paying-account.ts: refuseOnPayingAccount',
  why: 'Book-direct posted D 2018 / K 2018 for a receipt the owner paid when 2018 was picked for the purchase too: the cost was missing and the receipt read as booked. The staged voucher and its approval book the same lines and ask the same.',
  match: [
    // Answering the refusal by hand, without the rule.
    /['"`]INBOX_BOOK_ON_PAYING_ACCOUNT['"`]/,
  ],
  sanctioned: ['lib/operations/inbox-paying-account.ts'],
  allowed: {
    'extensions/general/mcp-server/tool-result.ts': 'lists the codes whose details an agent is given; it decides no refusal.',
  },
}
