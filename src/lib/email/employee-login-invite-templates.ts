import { getBranding } from '@/lib/branding/service'
import { INVITE_TTL_HOURS } from '@/lib/auth/invite-ttl'

/**
 * The mail an employee gets when the employer invites them to report their
 * own worked time and absence, and the one an association's member who is not
 * employed gets when invited to send in their expenses (expensesOnly).
 * Person-facing, so Swedish only, like the payslip mail.
 */
export interface EmployeeLoginInviteEmailData {
  companyName: string
  /** The address the invite went to: an account with it may accept. */
  email: string
  inviteUrl: string
  /**
   * Whether BankID sign-in is offered on this deployment: the employee may
   * then sign in with BankID instead (matched on their personnummer). Absent
   * or false, the mail names the email address only.
   */
  bankIdEnabled?: boolean
  /** For a person who is not employed and only reports expenses: the email address is the one way in. */
  expensesOnly?: boolean
  /** Brand override (WL-13): the app name of the company's brand. Absent = platform default. */
  appName?: string
}

const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function generateEmployeeLoginInviteEmailSubject(data: EmployeeLoginInviteEmailData): string {
  return data.expensesOnly
    ? `${data.companyName} bjuder in dig att skicka in utlägg`
    : `${data.companyName} bjuder in dig att rapportera tid och frånvaro`
}

function bodyLines(data: EmployeeLoginInviteEmailData, appName: string): string[] {
  if (data.expensesOnly) {
    return [
      `${data.companyName} sköter bokföringen i ${appName}. Med en egen inloggning skickar du själv in dina utlägg med kvitto. ${data.companyName} godkänner varje utlägg innan det betalas ut.`,
      `Du ser bara det du själv skickar in, inget annat.`,
      `Logga in eller skapa ett konto med e-postadressen ${data.email}.`,
    ]
  }
  return [
    `${data.companyName} sköter lönen i ${appName}. Med en egen inloggning rapporterar du själv din arbetade tid och din frånvaro, till exempel sjukdom eller vård av barn. Din arbetsgivare godkänner det du rapporterar innan det kommer med i lönen.`,
    `Du ser också dina egna lönebesked när din arbetsgivare har skickat dem, och inget annat i företaget.`,
    data.bankIdEnabled
      ? `Logga in med BankID, eller logga in eller skapa ett konto med e-postadressen ${data.email}.`
      : `Logga in eller skapa ett konto med e-postadressen ${data.email}.`,
  ]
}

const VALIDITY = `Länken är personlig och giltig i ${INVITE_TTL_HOURS} timmar. Om du inte väntade dig det här mejlet kan du bortse från det.`

export function generateEmployeeLoginInviteEmailHtml(data: EmployeeLoginInviteEmailData): string {
  const appName = data.appName ?? getBranding().appName
  const url = escapeHtml(data.inviteUrl)
  const paragraphs = bodyLines(data, appName)
    .map((line) => `<p style="margin: 0 0 16px 0; font-size: 15px;">${escapeHtml(line)}</p>`)
    .join('\n      ')

  return `
<!DOCTYPE html>
<html lang="sv">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(generateEmployeeLoginInviteEmailSubject(data))}</title>
</head>
<body style="margin: 0; padding: 0; font-family: ${SANS}; line-height: 1.6; color: #374151; background-color: #f5f4f1;">
  <div style="max-width: 520px; margin: 0 auto; padding: 40px 20px;">
    <div style="background: #ffffff; border-radius: 12px; padding: 40px 32px; border: 1px solid #e5e5e5;">
      <p style="margin: 0 0 4px 0; font-size: 13px; color: #888; letter-spacing: 0.05em;">${escapeHtml(appName.toUpperCase())}</p>
      <h1 style="margin: 0 0 16px 0; font-size: 22px; font-weight: 600; color: #111;">${data.expensesOnly ? 'Skicka in dina utlägg' : 'Rapportera tid och frånvaro'}</h1>
      ${paragraphs}
      <div style="margin: 28px 0;">
        <a href="${url}" style="display: inline-block; background: #111; color: #fff; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-size: 14px; font-weight: 500;">Öppna inbjudan</a>
      </div>
      <p style="margin: 0 0 16px 0; font-size: 13px; color: #666; word-break: break-all;">
        Länken går till: <a href="${url}" style="color: #666;">${url}</a>
      </p>
      <p style="margin: 0; font-size: 13px; color: #999;">${escapeHtml(VALIDITY)}</p>
    </div>
  </div>
</body>
</html>`
}

export function generateEmployeeLoginInviteEmailText(data: EmployeeLoginInviteEmailData): string {
  const appName = data.appName ?? getBranding().appName
  return [...bodyLines(data, appName), `Öppna inbjudan: ${data.inviteUrl}`, VALIDITY].join('\n\n')
}
