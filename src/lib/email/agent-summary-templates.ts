import { attestMailHtml, attestMailParagraph } from '@/lib/email/attest-mail-layout'
import { sanitizeSubjectLine, userTextToHtml } from '@/lib/email/user-text'

/** Log slug of the mail an AI connection sends its own user (lib/email/send-agent-summary.ts). */
export const AGENT_SUMMARY_TEMPLATE = 'agent_summary'

export interface AgentSummaryEmailData {
  companyName: string
  /** What the AI called the summary: one line of plain text. */
  subject: string
  /** The summary itself, plain text. Shown as written: no markup in it is read. */
  body: string
  /** The connection that wrote it, as the user named it; null when it has no name. */
  connectionName: string | null
  /** Where the button leads: the app, on the company's own brand domain when it has one. */
  appUrl: string
  /** Brand override (WL-13): the app name of the company's brand. */
  appName: string
}

/** The company first: a person with several companies sees whose summary it is. */
export function generateAgentSummaryEmailSubject(data: AgentSummaryEmailData): string {
  return sanitizeSubjectLine(`${data.companyName}: ${data.subject}`)
}

/** Says who wrote the text, above it: the sender is the platform, the words are not. */
function byline(data: AgentSummaryEmailData): string {
  const writer = data.connectionName ? `din AI-assistent (${data.connectionName})` : 'din AI-assistent'
  return `Skrivet av ${writer} om ${data.companyName}. ${data.appName} har inte granskat texten.`
}

function footer(data: AgentSummaryEmailData): string {
  return `Du får mejlet för att AI-assistenten som är ansluten till ditt konto i ${data.appName} skickade det till dig. Vill du inte ha fler, säg det till assistenten.`
}

export function generateAgentSummaryEmailHtml(data: AgentSummaryEmailData): string {
  return attestMailHtml({
    title: sanitizeSubjectLine(data.subject),
    bodyHtml:
      attestMailParagraph(byline(data)) +
      `<p style="margin: 0 0 16px 0; font-size: 15px; word-break: break-word;">${userTextToHtml(data.body)}</p>`,
    button: { label: `Öppna ${data.appName}`, url: data.appUrl },
    footer: footer(data),
    appName: data.appName,
  })
}

export function generateAgentSummaryEmailText(data: AgentSummaryEmailData): string {
  return `${sanitizeSubjectLine(data.subject)}\n\n${byline(data)}\n\n${data.body}\n\nÖppna ${data.appName}: ${data.appUrl}\n\n${footer(data)}\n`
}
