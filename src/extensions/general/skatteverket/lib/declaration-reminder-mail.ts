/**
 * The mail a few days before a momsdeklaration or an AGI is due, to a person
 * whose own Skatteverket connection to the company needs a new BankID login
 * (lib/declaration-reminder.ts decides who and when).
 *
 * What it says, and why: the declaration and its last day, that the
 * connection has to be renewed with BankID before anything can be sent from
 * the app, and that the login lasts about ten hours (lib/skatteverket/
 * session-lifetime.ts), so it is done when sending, not now. The button
 * starts that login; the declarations have a link each. Each link opens
 * the named company first (/oppna, lib/company/open-link.ts): a person in
 * several companies would otherwise land in whichever they had open last.
 * The look is the shared one of the attest and agent summary mails. Swedish
 * only, like the kvittens mail and every Skatteverket mail.
 */
import { getBranding } from '@/lib/branding/service'
import { attestMailHtml, attestMailParagraph, escapeHtml } from '@/lib/email/attest-mail-layout'
import { sanitizeSubjectLine } from '@/lib/email/user-text'

/** The template's name, as the send log speaks of it. */
export const DECLARATION_REMINDER_TEMPLATE = 'skv_declaration_reminder'

export type ReminderDeclaration = 'vat' | 'agi'

export interface DeclarationReminderMailData {
  /** The company's display name. */
  companyName: string
  /** The last day, ISO date. */
  dueDate: string
  /** What is due that day, at least one. */
  declarations: ReminderDeclaration[]
  /** Where each is sent from, absolute, through the company's /oppna link. */
  links: Record<ReminderDeclaration, string>
  /** Starts the BankID login to Skatteverket, absolute, through the company's /oppna link. */
  connectUrl: string
  /** Brand override: the app name of the company's brand. Absent = platform default. */
  appName?: string
}

const NAME: Record<ReminderDeclaration, string> = { vat: 'momsdeklarationen', agi: 'arbetsgivardeklarationen' }

/** The line before each link: where the declaration is sent from. */
const WHERE: Record<ReminderDeclaration, string> = {
  vat: 'Momsdeklarationen skickas från momssidan',
  agi: 'Arbetsgivardeklarationen skickas från lönekörningen',
}

const OPEN: Record<ReminderDeclaration, string> = { vat: 'Öppna momsdeklarationen', agi: 'Öppna lönekörningarna' }

/** What the mail is for: the button, and the last line above the footer in plain text. */
const CONNECT = 'Anslut till Skatteverket med BankID'

const ORDER: ReminderDeclaration[] = ['vat', 'agi']

// The due date is a calendar day: read and written in UTC so no zone moves it.
const DAY_MONTH = new Intl.DateTimeFormat('sv-SE', { timeZone: 'UTC', day: 'numeric', month: 'long' })
const DAY_MONTH_YEAR = new Intl.DateTimeFormat('sv-SE', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })

function day(iso: string, format: Intl.DateTimeFormat): string {
  return format.format(new Date(`${iso.slice(0, 10)}T00:00:00Z`))
}

function inOrder(data: DeclarationReminderMailData): ReminderDeclaration[] {
  return ORDER.filter((d) => data.declarations.includes(d))
}

/** "Momsdeklarationen", "Arbetsgivardeklarationen" or both, joined with "och". */
function declarationsText(data: DeclarationReminderMailData): string {
  const text = inOrder(data).map((d) => NAME[d]).join(' och ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export function declarationReminderSubject(data: DeclarationReminderMailData): string {
  return sanitizeSubjectLine(`${declarationsText(data)} för ${data.companyName} ska vara inne ${day(data.dueDate, DAY_MONTH)}`)
}

function lead(data: DeclarationReminderMailData): string {
  return `${declarationsText(data)} för ${data.companyName} ska vara inne hos Skatteverket senast ${day(data.dueDate, DAY_MONTH_YEAR)}.`
}

function connection(appName: string): string {
  return (
    `Din koppling till Skatteverket i ${appName} behöver en ny inloggning med BankID innan du kan skicka in därifrån. ` +
    'Inloggningen gäller i ungefär tio timmar, så gör den när du ska skicka in.'
  )
}

/** With two declarations due, "båda": having filed one is no reason to set the mail aside. */
function footer(data: DeclarationReminderMailData, appName: string): string {
  const filed = inOrder(data).length > 1 ? 'Har du redan lämnat in båda' : 'Har du redan lämnat in den'
  return (
    `${filed} kan du bortse från det här mejlet. ` +
    `Du får det för att du har kopplat ${data.companyName} till Skatteverket i ${appName}.`
  )
}

export function declarationReminderText(data: DeclarationReminderMailData): string {
  const appName = data.appName ?? getBranding().appName
  return [
    lead(data),
    '',
    ...inOrder(data).map((d) => `${WHERE[d]}: ${data.links[d]}`),
    '',
    connection(appName),
    '',
    `${CONNECT}: ${data.connectUrl}`,
    '',
    footer(data, appName),
  ].join('\n')
}

/** The BankID login is the button, right below what it is for; each declaration due is a link above. */
export function declarationReminderHtml(data: DeclarationReminderMailData): string {
  const appName = data.appName ?? getBranding().appName
  const links = inOrder(data).map((d) => {
    const url = escapeHtml(data.links[d])
    return `<p style="margin: 0 0 16px 0; font-size: 15px;">${escapeHtml(WHERE[d])}: <a href="${url}" style="color: #111;">${escapeHtml(OPEN[d])}</a></p>`
  })
  return attestMailHtml({
    title: declarationReminderSubject(data),
    bodyHtml: [attestMailParagraph(lead(data)), ...links, attestMailParagraph(connection(appName))].join(''),
    button: { label: CONNECT, url: data.connectUrl },
    showUrl: true,
    footer: footer(data, appName),
    appName,
  })
}
