export default {
  rule: 'account-message-length',
  says: 'A payment to a Swedish bank account from an account at Länsförsäkringar takes a message of at most 12 characters. A free-text message is cut to it when it is sent and held to it in the forms; an invoice number or an OCR is never cut.',
  home: 'src/lib/payments/account-message.ts: accountMessageMax, domesticAccountReference; a form reads account_message_max of the paying account',
  why: 'The bank refused a 13-character message on an utlägg payment while the forms took 25, so the person saw a failed payment and not the reason.',
  match: [
    // The bank compared by hand to decide a message.
    /ELLFSESS['"]\s*\?\s*\d/,
    // A second constant for an account payment's message length.
    /\bACCOUNT_MESSAGE_MAX\s*=\s*\d/,
  ],
  sanctioned: ['lib/payments/account-message.ts'],
}
