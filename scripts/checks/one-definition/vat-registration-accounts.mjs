export default {
  rule: 'vat-registration-accounts',
  says: 'An account belongs to a VAT registration in another country when vat_registration_accounts says so. What it is for, which one a new document takes, and which numbers suit are read in one place.',
  home: 'src/lib/vat/vat-registrations.ts: fetchVatRegistrations, fetchRegisteredVatAccounts; src/lib/vat/vat-registration-rules.ts: registrationAccountFor, accountSuitsPurpose',
  why: 'These accounts are what keeps another country\'s sales and VAT out of the Swedish return. A second reading of the table could book a document, or report it, in the wrong country.',
  match: [/\.from\(\s*['"`]vat_registration_accounts['"`]\s*\)/],
  sanctioned: ['lib/vat/vat-registrations.ts'],
  allowed: {
    'lib/bookkeeping/chart-of-accounts-service.ts': 'asks which registration holds an account before it is edited, deactivated or deleted.',
  },
}
