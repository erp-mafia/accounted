export default {
  rule: 'supplier-credit-on-its-own',
  says: 'A supplier\'s credit note may be registered on its own, below zero, unless it references one whole registered invoice or one that is credited already.',
  home: 'src/lib/supplier-invoices/credit-reading.ts: mayStandOnItsOwn',
  why: 'The inbox panel held the rule by itself, and the agent\'s tools, which did not know it, had a partial credit note booked as a verifikat that the leverantörsreskontra never held.',
  match: [
    /!==\s*'matched'\s*&&.*!==\s*'already_credited'/,
    /!==\s*'already_credited'\s*&&.*!==\s*'matched'/,
    /!==\s*'matched'\s*\|\|.*===\s*'supplier_amount'/,
  ],
  sanctioned: ['lib/supplier-invoices/credit-reading.ts'],
}
