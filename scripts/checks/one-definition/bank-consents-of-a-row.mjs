export default {
  rule: 'bank-consents-of-a-row',
  says: 'A bank connection row can name several consents at the bank (the one it signs or reads with, Svea\'s listing consent, one not ended at a removal), and whatever drops the row ends every one of them.',
  home: 'src/lib/bank-feed/service.ts: consentsOf, through dropAttempt, endUnendedConsents, disconnectBankFeedConnection and prepareConsentEnds',
  why: 'Each clean-up ended the one consent it thought of, session_id, and dropped the row: a signed listing consent no row named any more kept holding the company\'s place, and every later attempt was refused over a connection nobody could remove.',
  match: [
    // A consent read off the attempt by hand instead of asking consentsOf.
    /\b(listing|unended)_consent_id\b/,
    // A consent ended outside the service.
    /\.revokeConsent\(/,
  ],
  sanctioned: ['lib/bank-feed/service.ts'],
}
