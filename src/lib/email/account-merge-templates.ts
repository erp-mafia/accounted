import { getBranding } from '@/lib/branding/service'
import { ACCOUNT_MERGE_LINK_TTL_HOURS } from '@/lib/auth/account-merge'
import { unlinkable } from '@/lib/email/send-agent-summary'

/**
 * The mail sent to the address of a login someone asked to merge into theirs
 * (POST /api/account/merge). Opening its link in the asking login's session
 * is what proves that the same person holds both. Swedish only, like the other
 * account mails (lib/email/auth-templates.ts).
 */
export interface AccountMergeEmailData {
  /** The address of the signed-in login that asked, and survives. */
  intoEmail: string
  /** The address this mail goes to: the login that would be merged. */
  fromEmail: string
  mergeUrl: string
  /** Brand override (WL-13). Absent = platform default. */
  appName?: string
}

const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function generateAccountMergeEmailSubject(data: AccountMergeEmailData): string {
  return `Slå ihop ditt konto i ${data.appName ?? getBranding().appName}`
}

function bodyLines(data: AccountMergeEmailData, appName: string): string[] {
  // The whole address, for its owner to recognise, but never a link itself.
  const intoEmail = unlinkable(data.intoEmail)
  return [
    `Någon som är inloggad som ${intoEmail} vill slå ihop kontot ${data.fromEmail} med sitt konto i ${appName}.`,
    `Är det du? Öppna länken i webbläsaren där du är inloggad som ${intoEmail}. Du ser vad som flyttas innan något händer.`,
    `Efteråt loggar du in med ${intoEmail}, och allt som ${data.fromEmail} når finns där.`,
  ]
}

function validity(data: AccountMergeEmailData): string {
  return `Länken är personlig och giltig i ${ACCOUNT_MERGE_LINK_TTL_HOURS} timmar. Var det inte du kan du bortse från mejlet: inget händer om inte länken öppnas av ${unlinkable(data.intoEmail)}.`
}

export function generateAccountMergeEmailHtml(data: AccountMergeEmailData): string {
  const appName = data.appName ?? getBranding().appName
  const url = escapeHtml(data.mergeUrl)
  const paragraphs = bodyLines(data, appName)
    .map((line) => `<p style="margin: 0 0 16px 0; font-size: 15px;">${escapeHtml(line)}</p>`)
    .join('\n      ')

  return `
<!DOCTYPE html>
<html lang="sv">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(generateAccountMergeEmailSubject(data))}</title>
</head>
<body style="margin: 0; padding: 0; font-family: ${SANS}; line-height: 1.6; color: #374151; background-color: #f5f4f1;">
  <div style="max-width: 520px; margin: 0 auto; padding: 40px 20px;">
    <div style="background: #ffffff; border-radius: 12px; padding: 40px 32px; border: 1px solid #e5e5e5;">
      <p style="margin: 0 0 4px 0; font-size: 13px; color: #888; letter-spacing: 0.05em;">${escapeHtml(appName.toUpperCase())}</p>
      <h1 style="margin: 0 0 16px 0; font-size: 22px; font-weight: 600; color: #111;">Slå ihop två konton</h1>
      ${paragraphs}
      <div style="margin: 28px 0;">
        <a href="${url}" style="display: inline-block; background: #111; color: #fff; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-size: 14px; font-weight: 500;">Visa sammanslagningen</a>
      </div>
      <p style="margin: 0 0 16px 0; font-size: 13px; color: #666; word-break: break-all;">
        Länken går till: <a href="${url}" style="color: #666;">${url}</a>
      </p>
      <p style="margin: 0; font-size: 13px; color: #999;">${escapeHtml(validity(data))}</p>
    </div>
  </div>
</body>
</html>`
}

export function generateAccountMergeEmailText(data: AccountMergeEmailData): string {
  const appName = data.appName ?? getBranding().appName
  return [...bodyLines(data, appName), `Visa sammanslagningen: ${data.mergeUrl}`, validity(data)].join('\n\n')
}
