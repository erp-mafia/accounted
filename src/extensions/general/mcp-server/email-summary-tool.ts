/**
 * gnubok_email_summary: an AI connection mails its own user the summary of
 * what it did. A routine scheduled in the AI runs while nobody is there, and
 * its result otherwise shows only in the AI's app.
 *
 * It changes nothing in Accounted and reaches nobody but the person the
 * connection belongs to (lib/email/send-agent-summary.ts decides the address,
 * never the caller). That is why it needs only the scope a routine already
 * has to start (agent:read, as gnubok_get_task), why a viewer may use it, and
 * why it is the one write an unattended run may make (./unattended.ts).
 *
 * Search-only, since tools/list has no room (payload-size.bench.test.ts), and
 * carried by the stage bridge (ridesStageBridge in ./server.ts): a connection
 * made before the tool existed reaches it without being set up again.
 */
import { badArgument } from '@/lib/errors/refusal'
import { createLogger } from '@/lib/logger'
import { AGENT_SUMMARIES_PER_DAY, sendAgentSummary } from '@/lib/email/send-agent-summary'
import type { McpTool, McpToolAnnotations } from './server'

const log = createLogger('mcp-email-summary')

export const EMAIL_SUMMARY_TOOL_NAME = 'gnubok_email_summary'

const MAX_SUBJECT = 120
const MAX_BODY = 10_000

function textArgument(args: Record<string, unknown>, name: string, max: number): string {
  const value = typeof args[name] === 'string' ? (args[name] as string).trim() : ''
  if (!value) throw badArgument(name, `${name} is required`)
  if (value.length > max) throw badArgument(name, `${name} is too long (max ${max} characters)`)
  return value
}

export function createEmailSummaryTool(annotations: McpToolAnnotations): McpTool {
  return {
    name: EMAIL_SUMMARY_TOOL_NAME,
    keywords: ['mejl', 'mejla', 'maila', 'e-post', 'epost', 'sammanfattning', 'rutin', 'email', 'mail', 'routine', 'digest', 'notify'],
    title: 'Email Summary to the User',
    description:
      "Email the user a summary you wrote, when they asked to get it by email (for example from a scheduled routine). Goes only to the login address of this connection's own user; no other recipient can be set. Sends at once.",
    catalogVisibility: 'search',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        subject: {
          type: 'string',
          maxLength: MAX_SUBJECT,
          description: "One line, in the user's language. The company name is put in front of it.",
        },
        body: {
          type: 'string',
          maxLength: MAX_BODY,
          description: 'The summary as plain text with line breaks: Markdown and HTML are shown as typed. Links only to Accounted.',
        },
      },
      required: ['subject', 'body'],
    },
    outputSchema: {
      type: 'object',
      properties: { sent: { type: 'boolean' }, message: { type: 'string' } },
      required: ['sent', 'message'],
    },
    annotations,
    async execute(args, companyId, userId, supabase, actor) {
      const subject = textArgument(args, 'subject', MAX_SUBJECT)
      const body = textArgument(args, 'body', MAX_BODY)
      const result = await sendAgentSummary(supabase, {
        companyId,
        userId,
        subject,
        body,
        connectionName: actor?.label ?? null,
        log,
      })
      switch (result.outcome) {
        case 'sent':
          return { sent: true, message: "Sent to the login address of this connection's user." }
        case 'unknown':
          return { sent: false, message: 'Not confirmed: the mail may have gone out. Do not send it again; say so in your summary.' }
        case 'foreign_link':
          throw badArgument('body', `the text links outside Accounted (${result.link}). Name the thing instead of linking to it, then send again`)
        // Answers, not errors: no argument changes them, and an error envelope
        // would add its own advice to retry or to try another company.
        case 'rate_limited':
          return { sent: false, message: `Nothing was sent: at most ${AGENT_SUMMARIES_PER_DAY} summaries per company and 24 hours are mailed. Do not retry in this run.` }
        case 'no_address':
          return { sent: false, message: "Nothing was sent: this connection's user has no confirmed login address. Do not retry, for this or another company." }
        case 'unavailable':
          return { sent: false, message: 'Nothing was sent: this is a sandbox company, or the installation has no email service set up. Do not retry.' }
        case 'refused':
          return { sent: false, message: 'Nothing was sent: the email service refused the mail. Try once more, then leave it.' }
      }
    },
  }
}
