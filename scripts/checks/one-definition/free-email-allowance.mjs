export default {
  rule: 'free-email-allowance',
  says: 'Whether a company may email now is the free plan\'s monthly emails: every plan emails, one with email_send or one that pays (readCompanyPays) without a limit, any other FREE_EMAILS_PER_MONTH a month, every kind of customer email counted together. A send path asks freeEmailLimitRefusal before it writes (or freeEmailLimitResponse, or useEmailSending on a screen) and claimFreeEmails just before the provider, never the email_send grant.',
  home: 'src/lib/usage/free-email.ts: freeEmailLimitRefusal',
  why: 'Email was paid-only behind the email_send grant at each send path. Opened to every plan with a monthly cap (2026-12-09), a path that still asks the grant would keep a free company out, and one that asks nothing would send past the cap.',
  match: [
    /\b(?:has|require|use)Capability\([^)]*CAPABILITY\.email_send/,
  ],
  sanctioned: ['lib/usage/free-email.ts'],
  allowed: {
    'lib/reminders/gather.ts': 'Automatic reminders go out without a person only for a company that emails without a limit; a free company\'s wait for approval, and the approval asks the free emails.',
  },
}
