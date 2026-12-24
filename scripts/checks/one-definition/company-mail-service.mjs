export default {
  rule: 'company-mail-service',
  says: 'A mail about one company that lib/email/send-* writes goes through getCompanyEmailService: a sandbox company has no mail service, and a sandbox flag that cannot be read fails that send.',
  home: 'src/lib/email/company-email-service.ts: getCompanyEmailService',
  why: 'Each sender took the installation\'s mail service, and only some of the doors in front of them asked about the sandbox: invitations, attest requests and notices to employees went out from made-up books.',
  match: [/\bgetEmailService\(/],
  sanctioned: ['lib/email/company-email-service.ts'],
  allowed: {
    'lib/email/send-bank-connect-invite.ts': 'The signatory link is refused in a sandbox before the mail (lib/bank-feed/invites.ts).',
    'lib/email/send-byra-pay-request.ts': 'The ask is refused for a sandbox before the mail, by the trigger on byra_company_payers.',
    'lib/email/send-payment-signing-request.ts': 'A sandbox has no payment order to sign (lib/payments/orders/prepare.ts).',
    'lib/email/send-signing-completed.ts': 'Signing is not offered in a sandbox (lib/signing/requests.ts).',
    'lib/email/send-signing-progress.ts': 'Signing is not offered in a sandbox (lib/signing/requests.ts).',
    'lib/email/send-signing-request.ts': 'Signing is not offered in a sandbox (lib/signing/requests.ts).',
    'lib/email/send-team-invite.ts': 'A byrå invites its own staff: no company is concerned.',
  },
  scan: ['lib/email/send-'],
}
