export default {
  rule: 'skattekonto-looks-paid',
  says: 'Whether a payment to the skattekonto that waits to be signed looks made already (a bank row of exactly its amount with its OCR number, that no other payment has taken) has one answer, said wherever one that waits is listed or signed.',
  home: 'src/lib/payments/orders/skattekonto-looks-paid.ts: skattekontoPaymentsLookingPaid',
  why: 'A tax payment has no invoice that ends it. Salaries and supplier invoices were warned of, and a tax paid in the online bank meanwhile could be signed a second time without a word.',
  match: [/\bcode: 'same_ocr_bank_row'/],
  sanctioned: ['lib/payments/orders/skattekonto-looks-paid.ts'],
}
