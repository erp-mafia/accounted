import { getBranding } from '@/lib/branding/service'
import { formatCurrency } from '@/lib/utils'

/**
 * The mail an employee gets when the employer has decided an expense
 * (utlägg) they reported through their own login: approved, rejected with
 * the employer's own words, or no expense at all since the company's own
 * card paid. Employee-facing, so Swedish only, like the
 * invite and the payslip mail. It says what was decided and nothing about
 * when the money comes: how an approved expense is paid is the employer's
 * to choose afterwards.
 */
export interface EmployeeExpenseDecisionEmailData {
  companyName: string
  decision: 'approved' | 'rejected' | 'company_card'
  /** What the expense is called: the employee's own words, else the seller on the receipt. */
  what: string | null
  amount: number | null
  /** The employer's own words with the decision. */
  note: string | null
  /** The employee's own page. */
  pageUrl: string
  /** Brand override (WL-13): the app name of the company's brand. Absent = platform default. */
  appName?: string
}

const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const employer = (data: EmployeeExpenseDecisionEmailData) => data.companyName || 'Din arbetsgivare'

export function generateEmployeeExpenseDecisionEmailSubject(data: EmployeeExpenseDecisionEmailData): string {
  if (data.decision === 'company_card') return `${employer(data)} har tagit emot ditt kvitto`
  return data.decision === 'approved' ? `${employer(data)} har godkänt ditt utlägg` : `${employer(data)} har avslagit ditt utlägg`
}

/** The expense in a few words: what it is and what it came to, as far as either is known. */
function theExpense(data: EmployeeExpenseDecisionEmailData): string {
  const amount = data.amount !== null ? formatCurrency(data.amount) : null
  if (data.what && amount) return `${data.what}, ${amount}`
  return data.what ?? amount ?? ''
}

function heading(data: EmployeeExpenseDecisionEmailData): string {
  if (data.decision === 'company_card') return 'Ditt kvitto är mottaget'
  return data.decision === 'approved' ? 'Ditt utlägg är godkänt' : 'Ditt utlägg är avslaget'
}

function bodyLines(data: EmployeeExpenseDecisionEmailData): string[] {
  const expense = theExpense(data)
  const lines =
    data.decision === 'company_card'
      ? [
          expense ? `${employer(data)} har tagit emot ditt kvitto: ${expense}.` : `${employer(data)} har tagit emot ditt kvitto.`,
          `Köpet betalades med företagets kort, så det blir inget utlägg och inget betalas ut till dig. Du behöver inte göra något mer. Hör av dig till ${employer(data)} om du betalade med egna pengar.`,
        ]
      : data.decision === 'approved'
      ? [
          expense ? `${employer(data)} har godkänt ditt utlägg: ${expense}.` : `${employer(data)} har godkänt ditt utlägg.`,
          `Det betalas ut av ${employer(data)}. På din sida ser du när det är utbetalt.`,
        ]
      : [
          expense ? `${employer(data)} har avslagit ditt utlägg: ${expense}.` : `${employer(data)} har avslagit ditt utlägg.`,
          `Inget betalas ut för det. Hör av dig till ${employer(data)} om du har frågor, eller skicka in kvittot igen om något saknades.`,
        ]
  if (data.note) lines.splice(1, 0, `Meddelande från ${employer(data)}: ${data.note}`)
  return lines
}

export function generateEmployeeExpenseDecisionEmailHtml(data: EmployeeExpenseDecisionEmailData): string {
  const appName = data.appName ?? getBranding().appName
  const url = escapeHtml(data.pageUrl)
  const paragraphs = bodyLines(data)
    .map((line) => `<p style="margin: 0 0 16px 0; font-size: 15px;">${escapeHtml(line)}</p>`)
    .join('\n      ')

  return `
<!DOCTYPE html>
<html lang="sv">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(generateEmployeeExpenseDecisionEmailSubject(data))}</title>
</head>
<body style="margin: 0; padding: 0; font-family: ${SANS}; line-height: 1.6; color: #374151; background-color: #f5f4f1;">
  <div style="max-width: 520px; margin: 0 auto; padding: 40px 20px;">
    <div style="background: #ffffff; border-radius: 12px; padding: 40px 32px; border: 1px solid #e5e5e5;">
      <p style="margin: 0 0 4px 0; font-size: 13px; color: #888; letter-spacing: 0.05em;">${escapeHtml(appName.toUpperCase())}</p>
      <h1 style="margin: 0 0 16px 0; font-size: 22px; font-weight: 600; color: #111;">${escapeHtml(heading(data))}</h1>
      ${paragraphs}
      <div style="margin: 28px 0 0 0;">
        <a href="${url}" style="display: inline-block; background: #111; color: #fff; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-size: 14px; font-weight: 500;">Öppna din sida</a>
      </div>
    </div>
  </div>
</body>
</html>`
}

export function generateEmployeeExpenseDecisionEmailText(data: EmployeeExpenseDecisionEmailData): string {
  return [...bodyLines(data), `Öppna din sida: ${data.pageUrl}`].join('\n\n')
}
