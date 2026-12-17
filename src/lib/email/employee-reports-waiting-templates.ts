import { getBranding } from '@/lib/branding/service'
import { attestMailHtml, attestMailList, attestMailParagraph, escapeHtml } from '@/lib/email/attest-mail-layout'

/**
 * The mail a company's owners and admins get when employees, or an
 * association's members who are not employed, have sent in something new for
 * approval through their own login: expenses with a
 * receipt, absence, worked time and pay additions. It says what waits, by
 * kind, and where it is approved. At most one per working day, and only when
 * something came in since the last one (lib/operations/
 * employee-reports-waiting-mail.ts). Swedish only, like the other mails that
 * tell a member something waits.
 */
export interface EmployeeReportsWaiting {
  expenses: number
  absence: number
  workedHours: number
  payInputs: number
}

export interface EmployeeReportsWaitingEmailData {
  companyName: string
  /** Everything that waits now, by kind. */
  waiting: EmployeeReportsWaiting
  /** How many of them came in since the last mail. */
  newCount: number
  /** The app's address for this company's brand, without a trailing slash. */
  baseUrl: string
  /** Brand override (WL-13): the app name of the company's brand. Absent = platform default. */
  appName?: string
}

const totalOf = (waiting: EmployeeReportsWaiting) => waiting.expenses + waiting.absence + waiting.workedHours + waiting.payInputs

export function generateEmployeeReportsWaitingEmailSubject(data: EmployeeReportsWaitingEmailData): string {
  return `${data.companyName}: ${totalOf(data.waiting)} att godkänna`
}

/** What waits, one line per kind that has any. */
function lines(waiting: EmployeeReportsWaiting): string[] {
  const out: string[] = []
  if (waiting.expenses > 0) out.push(`${waiting.expenses} utlägg med kvitto`)
  if (waiting.absence > 0) out.push(waiting.absence === 1 ? '1 frånvaroanmälan' : `${waiting.absence} frånvaroanmälningar`)
  if (waiting.workedHours > 0) out.push(waiting.workedHours === 1 ? '1 dag med rapporterad tid' : `${waiting.workedHours} dagar med rapporterad tid`)
  if (waiting.payInputs > 0) out.push(`${waiting.payInputs} tillägg`)
  return out
}

function lead(data: EmployeeReportsWaitingEmailData): string {
  const came = data.newCount === 1 ? 'en ny sak' : `${data.newCount} nya saker`
  return `${data.companyName} har fått in ${came} sedan förra mejlet. Det här väntar på godkännande:`
}

/** Where each kind is approved: expenses on Utlägg, the rest on Löner. */
function where(waiting: EmployeeReportsWaiting): string {
  const payroll = waiting.absence + waiting.workedHours + waiting.payInputs > 0
  if (waiting.expenses > 0 && payroll) return 'Utlägg godkänner du under Utlägg, resten under Löner.'
  return waiting.expenses > 0 ? 'Du godkänner dem under Utlägg.' : 'Du godkänner dem under Löner.'
}

/** The one button: to Utlägg when only expenses wait, else to Löner. */
function button(data: EmployeeReportsWaitingEmailData): { label: string; url: string } {
  const onlyExpenses = data.waiting.expenses > 0 && data.waiting.expenses === totalOf(data.waiting)
  return onlyExpenses
    ? { label: 'Öppna Utlägg', url: `${data.baseUrl}/expenses` }
    : { label: 'Öppna Löner', url: `${data.baseUrl}/salary` }
}

function footer(data: EmployeeReportsWaitingEmailData, appName: string): string {
  return `Du får mejlet för att du är ägare eller administratör i ${data.companyName}. Det skickas högst en gång per arbetsdag, och bara när något nytt har skickats in. Står du i ett annat bolag i ${appName}, byt till ${data.companyName} först.`
}

export function generateEmployeeReportsWaitingEmailHtml(data: EmployeeReportsWaitingEmailData): string {
  const appName = data.appName ?? getBranding().appName
  return attestMailHtml({
    title: generateEmployeeReportsWaitingEmailSubject(data),
    bodyHtml: `${attestMailParagraph(lead(data))}
      ${attestMailList(lines(data.waiting).map((line) => escapeHtml(line)))}
      ${attestMailParagraph(where(data.waiting))}`,
    button: button(data),
    footer: footer(data, appName),
    appName,
  })
}

export function generateEmployeeReportsWaitingEmailText(data: EmployeeReportsWaitingEmailData): string {
  const appName = data.appName ?? getBranding().appName
  const link = button(data)
  return [lead(data), '', ...lines(data.waiting).map((line) => `- ${line}`), '', where(data.waiting), '', `${link.label}: ${link.url}`, '', footer(data, appName)].join('\n')
}
