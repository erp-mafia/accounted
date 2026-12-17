export default {
  rule: 'cash-account-held-by-bank',
  says: 'A bank connection holds a cash account until it is revoked: a revoked one holds nothing, although its id can still be on the row.',
  home: 'src/lib/cash-accounts/held-by-bank.ts: isHeldByBank',
  why: 'Inställningar read any connection id as held, so an archived account left on a revoked connection was not listed under Avstängda bankkonton, the way back its own dialog promises, and rows imported to it landed on a hidden account.',
  match: [/\bbank_connection\??\.status\s*!==?\s*'revoked'/],
  sanctioned: ['lib/cash-accounts/held-by-bank.ts'],
}
