export default {
  rule: 'bank-app-payment-code',
  says: 'The UsingQR payment code a Swedish bank app scans (version and type first, the mandatory fields, YYYYMMDD dates, the amount to the öre, a giro as the account, plain ASCII) is written in one place, for the code on the customer invoice and the codes in the payment dialogs.',
  home: 'src/lib/bankgiro/using-qr.ts: buildUsingQrPayload',
  why: 'The invoice PDF wrote the code by hand; the supplier and skattekonto payment dialogs needing one too would have been a second and third copy of a format the spec asks to be implemented exactly, where a slip pays the wrong account or amount.',
  match: [/\buqr\s*:/],
  sanctioned: ['lib/bankgiro/using-qr.ts'],
}
