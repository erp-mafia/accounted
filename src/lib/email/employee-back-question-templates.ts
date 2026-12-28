import { getBranding } from '@/lib/branding/service'
import { attestMailHtml, attestMailParagraph } from '@/lib/email/attest-mail-layout'

/**
 * The morning mail to an employee whose sick or vab report ended on the last
 * working day: the page asks whether they are back, and this points them to
 * it, since nobody opens a page to be asked. It names the absence only as
 * absence: what kind it was stays on the person's own page. Swedish only,
 * like the other mails to an employee.
 */
export interface EmployeeBackQuestionEmailData {
  companyName: string
  /** The last day the report covered (YYYY-MM-DD). */
  lastDay: string
  /** The employee's own page. */
  pageUrl: string
  /** Brand override (WL-13): the app name of the company's brand. Absent = platform default. */
  appName?: string
}

const IN_WORDS = new Intl.DateTimeFormat('sv-SE', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })
const dayInWords = (iso: string) => IN_WORDS.format(new Date(`${iso}T12:00:00Z`))

const employer = (data: EmployeeBackQuestionEmailData) => data.companyName || 'din arbetsgivare'

export function generateEmployeeBackQuestionEmailSubject(): string {
  return 'Är du tillbaka på jobbet i dag?'
}

function body(data: EmployeeBackQuestionEmailData): string[] {
  return [
    `Din frånvaro hos ${employer(data)} gällde till och med ${dayInWords(data.lastDay)}. Är du tillbaka på jobbet i dag?`,
    'Svara på din sida, det tar ett tryck. Svarar du inte räknas frånvaron som slut den dagen.',
  ]
}

function footer(data: EmployeeBackQuestionEmailData, appName: string): string {
  return `Du får mejlet för att du rapporterar frånvaro till ${employer(data)} i ${appName}.`
}

export function generateEmployeeBackQuestionEmailHtml(data: EmployeeBackQuestionEmailData): string {
  const appName = data.appName ?? getBranding().appName
  return attestMailHtml({
    title: generateEmployeeBackQuestionEmailSubject(),
    bodyHtml: body(data).map(attestMailParagraph).join('\n      '),
    button: { label: 'Öppna din sida', url: data.pageUrl },
    footer: footer(data, appName),
    appName,
  })
}

export function generateEmployeeBackQuestionEmailText(data: EmployeeBackQuestionEmailData): string {
  const appName = data.appName ?? getBranding().appName
  return [...body(data), `Öppna din sida: ${data.pageUrl}`, footer(data, appName)].join('\n\n')
}
