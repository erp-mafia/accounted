export default {
  rule: 'email-send-outcome',
  says: 'Whether an email went out, was refused, or may have gone out is read through sendOutcome: only outcomeUnknown false is a refusal, an absent flag is unknown.',
  home: 'src/lib/email/send-outcome.ts: sendOutcome',
  why: 'Each door read the flag itself, and the invoice and payslip doors did not read it at all: a lost reply was shown as "could not be sent", so people sent again and the recipient got the mail twice (#5223).',
  match: [/\boutcomeUnknown\s*[!=]==\s*false/],
  sanctioned: ['lib/email/send-outcome.ts'],
  allowed: {
    'lib/reminders/policy.ts': 'The outcome stored on an earlier reminder, read from the reminder history, not the answer of a send.',
  },
}
