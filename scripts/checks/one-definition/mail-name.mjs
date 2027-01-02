// Every file that sends a mail, and who reads it. A new sender fails this guard
// until it has a line here: its names go through mailName, or its reader is one
// of the others.
export const THROUGH_MAIL_NAME = 'its names go through mailName, and a title, a role or an address through unlinkable.'
const OWN_MEMBERS = "to the company's own members."
const OWN_CUSTOMER = "the company's own mail to its customer, with its own texts and contact details."
const TO_US = 'to us who run the app.'
const NO_TYPED_NAME = "no name somebody typed is in it, only the brand's."

const rule = {
  rule: 'mail-name',
  says: "A name somebody typed (a company's, a person's, a bank's) goes through mailName in a mail we send in our name to a reader outside the sender's company; a title, a role or an address goes through unlinkable, which keeps it whole.",
  home: 'src/lib/email/mail-name.ts: mailName for a name, src/lib/email/send-agent-summary.ts: unlinkable for a title, a role or an address',
  why: 'Each mail took the rule on by itself, and two mails to employees were missed: a new sender is listed in scripts/checks/one-definition/mail-name.mjs with who reads it.',
  match: [/\.sendEmail\(/],
  allowed: {
    'app/api/account/merge/route.ts': 'holds two login addresses, which the reader has to be able to copy.',
    'app/api/auth/email-hook/route.ts': NO_TYPED_NAME,
    'app/api/support/contact/route.ts': TO_US,
    'extensions/general/bolagsverket/lib/first-filing-notice.ts': TO_US,
    'extensions/general/cloud-backup/lib/backup-alert.ts': OWN_MEMBERS,
    'extensions/general/skatteverket/lib/declaration-reminder.ts': OWN_MEMBERS,
    'extensions/general/skatteverket/lib/kvittens-notification.ts': OWN_MEMBERS,
    'extensions/general/tic/lib/bankid-confirmation-mail.ts': NO_TYPED_NAME,
    'lib/agent-skills/community-notify.ts': 'to the author of what the mail names, and to us who review it.',
    'lib/bank-feed/switch-notifications.ts': OWN_MEMBERS,
    'lib/bank-sync/consent-expiry-notification.ts': OWN_MEMBERS,
    'lib/clients/connect-link/mail.ts': THROUGH_MAIL_NAME,
    'lib/cron/watch.ts': TO_US,
    'lib/email/send-agent-summary.ts': 'to the person whose AI connection writes it, all of it through unlinkable.',
    'lib/email/send-attest-batch.ts': OWN_MEMBERS,
    'lib/email/send-attest-decision.ts': OWN_MEMBERS,
    'lib/email/send-attest-request.ts': OWN_MEMBERS,
    'lib/email/send-bank-connect-invite.ts': THROUGH_MAIL_NAME,
    'lib/email/send-byra-pay-request.ts': THROUGH_MAIL_NAME,
    'lib/email/send-company-invite.ts': THROUGH_MAIL_NAME,
    'lib/email/send-employee-back-question.ts': THROUGH_MAIL_NAME,
    'lib/email/send-employee-expense-decision.ts': THROUGH_MAIL_NAME,
    'lib/email/send-employee-login-invite.ts': THROUGH_MAIL_NAME,
    'lib/email/send-employee-reports-waiting.ts': OWN_MEMBERS,
    'lib/email/send-ombud-link.ts': THROUGH_MAIL_NAME,
    'lib/email/send-payment-signing-request.ts': THROUGH_MAIL_NAME,
    'lib/email/send-signing-completed.ts': THROUGH_MAIL_NAME,
    'lib/email/send-signing-progress.ts': OWN_MEMBERS,
    'lib/email/send-signing-request.ts': THROUGH_MAIL_NAME,
    'lib/email/send-take-in-request.ts': THROUGH_MAIL_NAME,
    'lib/email/send-team-invite.ts': THROUGH_MAIL_NAME,
    'lib/events/handlers/agent-feedback-relay-handler.ts': TO_US,
    'lib/invoices/invoice-deliveries.ts': OWN_CUSTOMER,
    'lib/invoices/payment-confirmation-send.ts': OWN_CUSTOMER,
    'lib/invoices/peppol-daily-report.ts': TO_US,
    'lib/invoices/peppol-health.ts': 'to us, and to the member who sent the invoice.',
    'lib/invoices/peppol-settings-service.ts': OWN_MEMBERS,
    'lib/payments/allowance.ts': TO_US,
    'lib/payments/orders/outcome-notify.ts': OWN_MEMBERS,
    'lib/payments/orders/stopped-signings.ts': TO_US,
    'lib/reminders/channels/email.ts': OWN_CUSTOMER,
    'lib/salary/payslips/send.ts': 'its names go through mailName in lib/salary/payslips/email-template.ts.',
    'lib/sales-orders/order-confirmation.ts': OWN_CUSTOMER,
    'lib/usage/byra-billing.ts': TO_US,
    'lib/usage/charge-mails.ts': OWN_MEMBERS,
    'lib/usage/requests.ts': TO_US,
  },
}

export default rule
