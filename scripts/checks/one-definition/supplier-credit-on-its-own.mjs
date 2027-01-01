export default {
  rule: 'supplier-credit-on-its-own',
  says: 'A supplier\'s credit note is registered on its own, below zero, when it is not for exactly one whole registered invoice and the invoice it references is not credited already.',
  home: 'src/lib/supplier-invoices/credit-reading.ts: creditsNoWholeInvoice',
  why: 'The inbox panel held the rule by itself, and the agent\'s tools, which did not know it, had a partial credit note booked as a verifikat that the leverantörsreskontra never held.',
  match: [/!==\s*'matched'\s*&&.*!==\s*'already_credited'/, /!==\s*'already_credited'\s*&&.*!==\s*'matched'/],
  sanctioned: ['lib/supplier-invoices/credit-reading.ts'],
}
