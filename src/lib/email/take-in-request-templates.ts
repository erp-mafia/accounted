import { getBranding } from '@/lib/branding/service'

/** The template's name, as the send log speaks of it. */
export const TAKE_IN_REQUEST_TEMPLATE = 'take_in_request'

export interface TakeInRequestEmailData {
  /** The company the byrå asks to take in. */
  companyName: string
  /** The byrå's name. */
  byraName: string
  /** The person at the byrå who asked. */
  requester: string
  /** Inställningar > Användare of the company, where the owner answers. */
  answerUrl: string
  /** Brand override (WL-13): the app name of the company's brand. Absent = platform default. */
  appName?: string
}

const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function generateTakeInRequestEmailSubject(data: TakeInRequestEmailData): string {
  return `${data.byraName} vill ta in ${data.companyName} bland sina klienter`
}

/**
 * Who asks, what a yes means, and where to answer, with the link's URL in
 * clear text beside the button. Nothing happens without the owner's yes, and
 * the mail says so. The recipient is a Swedish company owner, so the mail is
 * Swedish only, like the other mails a byrå sends its clients.
 */
export function generateTakeInRequestEmailHtml(data: TakeInRequestEmailData): string {
  const appName = data.appName ?? getBranding().appName
  const company = escapeHtml(data.companyName)
  const byra = escapeHtml(data.byraName)
  const requester = escapeHtml(data.requester)
  const url = escapeHtml(data.answerUrl)

  return `
<!DOCTYPE html>
<html lang="sv">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${byra} vill ta in ${company}</title>
</head>
<body style="margin: 0; padding: 0; font-family: ${SANS}; line-height: 1.6; color: #374151; background-color: #f5f4f1;">
  <div style="max-width: 520px; margin: 0 auto; padding: 40px 20px;">
    <div style="background: #ffffff; border-radius: 12px; padding: 40px 32px; border: 1px solid #e5e5e5;">
      <p style="margin: 0 0 4px 0; font-size: 13px; color: #888; letter-spacing: 0.05em;">${escapeHtml(appName.toUpperCase())}</p>
      <h1 style="margin: 0 0 16px 0; font-size: 22px; font-weight: 600; color: #111;">${byra} vill ta in ${company}</h1>
      <p style="margin: 0 0 16px 0; font-size: 15px;">
        <strong>${requester}</strong> på ${byra} ber att få ta in ${company} bland byråns klienter i ${escapeHtml(appName)}.
      </p>
      <p style="margin: 0 0 16px 0; font-size: 15px;">
        Inget försvinner: bokföringen, underlagen och användarna ligger kvar. Byråns medarbetare får tillgång till bolaget. Välj ${company} och svara under Inställningar &gt; Användare.
      </p>
      <div style="margin: 28px 0;">
        <a href="${url}" style="display: inline-block; background: #111; color: #fff; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-size: 14px; font-weight: 500;">Svara</a>
      </div>
      <p style="margin: 0 0 16px 0; font-size: 13px; color: #666; word-break: break-all;">
        Länken går till: <a href="${url}" style="color: #666;">${url}</a>
      </p>
      <p style="margin: 0; font-size: 13px; color: #999;">
        Inget händer utan ditt godkännande. Om du inte väntade dig det här mejlet kan du bortse från det.
      </p>
    </div>
  </div>
</body>
</html>`
}

export function generateTakeInRequestEmailText(data: TakeInRequestEmailData): string {
  const appName = data.appName ?? getBranding().appName
  return [
    `${data.requester} på ${data.byraName} ber att få ta in ${data.companyName} bland byråns klienter i ${appName}.`,
    '',
    `Inget försvinner: bokföringen, underlagen och användarna ligger kvar. Byråns medarbetare får tillgång till bolaget. Välj ${data.companyName} och svara under Inställningar > Användare.`,
    '',
    `Svara: ${data.answerUrl}`,
    '',
    'Inget händer utan ditt godkännande. Om du inte väntade dig det här mejlet kan du bortse från det.',
  ].join('\n')
}
