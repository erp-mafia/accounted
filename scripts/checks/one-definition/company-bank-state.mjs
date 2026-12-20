export default {
  rule: 'company-bank-state',
  says: 'How far a company has come with connecting its bank (connected, waiting for its accounts or a signature, refused, abandoned, never started) is one reading of all its connection rows.',
  home: 'src/lib/bank-sync/company-bank-state.ts: readBankStateRows and companyBankState',
  why: 'Hem, its chips, the getting-started steps and the books act each asked only for active connections, so a connection that waited for its accounts, or that the bank refused, read as never started while the transactions page asked for the accounts.',
  match: [/\.from\(\s*['"]bank_connections['"]\s*\)/],
  sanctioned: [
    // The accounts of the one connection the person is choosing from.
    'components/onboarding/books/steps/BankStep.tsx',
  ],
  // What tells a person how their setup stands; elsewhere one status is the question itself (what to sync, what to renew).
  scan: ['app/(dashboard)/hem-', 'components/dashboard', 'components/onboarding', 'lib/onboarding'],
}
