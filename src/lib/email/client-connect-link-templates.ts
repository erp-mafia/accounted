import { getBranding } from '@/lib/branding/service'
import { attestMailHtml, attestMailParagraph, escapeHtml } from './attest-mail-layout'

/**
 * The mails of a client connect link (lib/clients/connect-link): the link to
 * the client's representative, the reminder that follows when it waits, and
 * the note to the sender when everything is connected. The representative
 * reads Swedish; so does the byrå.
 */
export const CLIENT_LINK_INVITE_TEMPLATE = 'client_connect_link'
export const CLIENT_LINK_REMINDER_TEMPLATE = 'client_connect_link_reminder'
export const CLIENT_LINK_DONE_TEMPLATE = 'client_connect_link_done'

/** The things a link asks for, as a mail names them, in page order. */
export type ClientLinkMailStep = 'kyc' | 'bank' | 'skatteverket' | 'kivra'

const STEP_LINE: Readonly<Record<ClientLinkMailStep, string>> = {
  kyc: 'Svara på en fråga från byrån',
  bank: 'Koppla banken',
  skatteverket: 'Godkänn ombud hos Skatteverket',
  kivra: 'Ta emot företagets post från Kivra',
}

export interface ClientLinkInviteEmailData {
  companyName: string
  /** The byrå's name, or the company's own when the sender is not in a byrå. */
  requester: string
  /** The steps the link asks for, in page order (the PEP answer is not named as a step of its own). */
  steps: readonly ClientLinkMailStep[]
  url: string
  /** The sender's own line, when they wrote one. */
  note: string | null
  /** The last day the link opens, written out ("15 januari"). */
  expiresOn: string
  appName?: string
}

/** The connections a mail lists; the PEP answer is part of the start, not a line of its own. */
function connectionSteps(steps: readonly ClientLinkMailStep[]): ClientLinkMailStep[] {
  return steps.filter((step) => step !== 'kyc')
}

function minutes(steps: readonly ClientLinkMailStep[]): number {
  return Math.max(2, connectionSteps(steps).length * 2)
}

function stepList(steps: readonly ClientLinkMailStep[]): string {
  const items = connectionSteps(steps)
    .map((step) => `<li style="margin: 0 0 4px 0;">${STEP_LINE[step]}</li>`)
    .join('')
  return items ? `<ol style="margin: 0 0 16px 0; padding-left: 20px; font-size: 15px;">${items}</ol>` : ''
}

export function generateClientLinkInviteEmailSubject(data: ClientLinkInviteEmailData): string {
  return `${data.requester}: koppla ${data.companyName} med BankID`
}

/**
 * Who asks, what it is, how long it takes, the steps as a short list, the
 * button with its URL in clear text beside it (so it does not pattern-match
 * phishing), and how long the link holds.
 */
export function generateClientLinkInviteEmailHtml(data: ClientLinkInviteEmailData): string {
  const appName = data.appName ?? getBranding().appName
  const company = escapeHtml(data.companyName)
  const note = data.note ? `<p style="margin: 0 0 16px 0; font-size: 15px; white-space: pre-line;">${escapeHtml(data.note)}</p>` : ''
  return attestMailHtml({
    title: `Koppla ${data.companyName}`,
    bodyHtml:
      `<p style="margin: 0 0 16px 0; font-size: 15px;"><strong>${escapeHtml(data.requester)}</strong> sköter bokföringen för ${company} i ${escapeHtml(appName)} och behöver att du kopplar företaget. Det tar ungefär ${minutes(data.steps)} minuter med BankID, och du behöver inget konto.</p>` +
      note +
      stepList(data.steps),
    button: { label: 'Börja', url: data.url },
    showUrl: true,
    footer: `Länken gäller till ${data.expiresOn}. Om du inte väntade dig det här mejlet kan du bortse från det.`,
    appName,
  })
}

export function generateClientLinkInviteEmailText(data: ClientLinkInviteEmailData): string {
  const appName = data.appName ?? getBranding().appName
  const lines = [
    `${data.requester} sköter bokföringen för ${data.companyName} i ${appName} och behöver att du kopplar företaget. Det tar ungefär ${minutes(data.steps)} minuter med BankID, och du behöver inget konto.`,
  ]
  if (data.note) lines.push('', data.note)
  const steps = connectionSteps(data.steps)
  if (steps.length > 0) lines.push('', ...steps.map((step, index) => `${index + 1}. ${STEP_LINE[step]}`))
  lines.push('', `Börja: ${data.url}`, '', `Länken gäller till ${data.expiresOn}. Om du inte väntade dig det här mejlet kan du bortse från det.`)
  return lines.join('\n')
}

export interface ClientLinkReminderEmailData {
  companyName: string
  requester: string
  /** What is still left, in page order. */
  remaining: readonly ClientLinkMailStep[]
  url: string
  expiresOn: string
  appName?: string
}

export function generateClientLinkReminderEmailSubject(data: ClientLinkReminderEmailData): string {
  return `Påminnelse: koppla ${data.companyName}`
}

/** Calm: what is left, one button. No hurry beyond the link's own last day. */
export function generateClientLinkReminderEmailHtml(data: ClientLinkReminderEmailData): string {
  return attestMailHtml({
    title: `Det här är kvar för ${data.companyName}`,
    bodyHtml:
      `<p style="margin: 0 0 16px 0; font-size: 15px;"><strong>${escapeHtml(data.requester)}</strong> skickade en länk för att koppla ${escapeHtml(data.companyName)}. Det här är kvar, och du fortsätter där du slutade:</p>` +
      stepList(data.remaining),
    button: { label: 'Fortsätt', url: data.url },
    showUrl: true,
    footer: `Länken gäller till ${data.expiresOn}.`,
    appName: data.appName,
  })
}

export function generateClientLinkReminderEmailText(data: ClientLinkReminderEmailData): string {
  const steps = connectionSteps(data.remaining)
  return [
    `${data.requester} skickade en länk för att koppla ${data.companyName}. Det här är kvar, och du fortsätter där du slutade:`,
    '',
    ...steps.map((step, index) => `${index + 1}. ${STEP_LINE[step]}`),
    '',
    `Fortsätt: ${data.url}`,
    '',
    `Länken gäller till ${data.expiresOn}.`,
  ].join('\n')
}

export interface ClientLinkDoneEmailData {
  companyName: string
  /** Who did it: the name from their BankID, and whether the register lists them as signing for the company. Null when nobody identified on the link (everything was connected in the app). */
  person: { name: string; signatory: boolean } | null
  /** What the link asked for, in page order, all done now (Skatteverket may still be registering). */
  steps: readonly ClientLinkMailStep[]
  /** Skatteverket's register has not listed the signed appointment yet. */
  skatteverketWaiting: boolean
  /** The byrå's own kundkännedom assessment of the client is left to make. */
  assessmentLeft: boolean
  /** The byrå's client list; with an assessment left, opened on the client's kundkännedom. */
  clientsUrl: string
  appName?: string
}

const DONE_LINE: Readonly<Record<ClientLinkMailStep, string>> = {
  kyc: 'Svarade på frågan om politiskt utsatt ställning',
  bank: 'Banken är kopplad',
  skatteverket: 'Ombud hos Skatteverket är godkänt',
  kivra: 'Kivra är kopplat',
}

function doneIntro(data: ClientLinkDoneEmailData): string {
  if (!data.person) return `Allt som länken för ${data.companyName} bad om är klart:`
  const who = data.person.signatory ? `${data.person.name} (firmatecknare)` : `${data.person.name} (inte firmatecknare enligt Bolagsverket)`
  return `${who} legitimerade sig med BankID och gjorde klart det som länken för ${data.companyName} bad om:`
}

function doneLine(step: ClientLinkMailStep, skatteverketWaiting: boolean): string {
  return step === 'skatteverket' && skatteverketWaiting ? 'Ombud hos Skatteverket är signerat, Skatteverket bekräftar det strax' : DONE_LINE[step]
}

/** What the person did, in the order they did it, and last what waits for the byrå. */
function doneLines(data: ClientLinkDoneEmailData): string[] {
  const done = data.steps.filter((step) => !(data.assessmentLeft && step === 'kyc')).map((step) => doneLine(step, data.skatteverketWaiting))
  return data.assessmentLeft ? [...done, 'Svaren till kundkännedomen finns, din riskbedömning är kvar'] : done
}

function doneTitle(data: ClientLinkDoneEmailData): string {
  return data.assessmentLeft ? `${data.companyName} är klart, din bedömning är kvar` : `${data.companyName} är kopplat`
}

export function generateClientLinkDoneEmailSubject(data: ClientLinkDoneEmailData): string {
  return doneTitle(data)
}

export function generateClientLinkDoneEmailHtml(data: ClientLinkDoneEmailData): string {
  const items = doneLines(data).map((line) => `<li style="margin: 0 0 4px 0;">${line}</li>`).join('')
  return attestMailHtml({
    title: doneTitle(data),
    bodyHtml:
      attestMailParagraph(doneIntro(data)) +
      `<ul style="margin: 0 0 16px 0; padding-left: 20px; font-size: 15px;">${items}</ul>`,
    button: { label: data.assessmentLeft ? 'Gör bedömningen' : 'Öppna klienter', url: data.clientsUrl },
    footer: 'Du får det här mejlet för att du skickade länken.',
    appName: data.appName,
  })
}

export function generateClientLinkDoneEmailText(data: ClientLinkDoneEmailData): string {
  return [
    doneIntro(data),
    '',
    ...doneLines(data).map((line) => `- ${line}`),
    '',
    `${data.assessmentLeft ? 'Gör bedömningen' : 'Klienter'}: ${data.clientsUrl}`,
  ].join('\n')
}
