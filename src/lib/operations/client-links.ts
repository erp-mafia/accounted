import { z } from 'zod'
import { defineOperation, type OperationContext, type OperationOutcome } from './types'
import { CLIENT_LINK_SENDS_PER_DAY, SendClientLinkSchema, sendClientLink, type ClientLinkScope } from '@/lib/clients/connect-link/send'
import { CLIENT_LINK_STEPS } from '@/lib/clients/connect-link/steps'
import { CLIENT_LINK_TTL_DAYS } from '@/lib/clients/connect-link/tokens'

/**
 * The byrå's client connect link for its own portal or system: the same send
 * as Skicka länk on Klienter (lib/clients/connect-link/send.ts), on the
 * client company of the call. The client's representative opens
 * /anslut/<token> without an Accounted account, identifies once with BankID,
 * answers the byrå's PEP question and connects the bank, Skatteverket and
 * Kivra.
 *
 * Authorization: the door has established that the key's user is a member of
 * the client company. The link's own rule asks the rest of the database
 * (byra_task_clients_for): the user is in the byrå team the client belongs to
 * and may write for it. The send then gives the bank and Kivra steps only to a
 * company owner or admin, as on Klienter.
 *
 * The REST door only: an agent would mail an outside person, which the MCP
 * server stages for approval, and staging this kind is a later change.
 */

const META = { request_id: 'req_…', api_version: '2026-05-12' }

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/** The byrå team the call's client belongs to, if the key's user may send the client a link. */
async function clearedScope(ctx: OperationContext): Promise<ClientLinkScope | Failure> {
  // Asked for this client alone: all of a user's clients can pass PostgREST's 1000-row cap.
  const { data, error } = await ctx.supabase
    .rpc('byra_task_clients_for', { p_user_id: ctx.userId, p_for_write: true })
    .eq('company_id', ctx.companyId)
  if (error) throw error
  const wanted = ctx.companyId.toLowerCase()
  const pair = ((data ?? []) as Array<{ team_id: string; company_id: string }>).find((row) => row.company_id.toLowerCase() === wanted)
  if (!pair) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      messageSv: 'Företaget är inte en klient till en byrå du är med i, eller så kan du bara läsa det. Länken till kunden skickas av byråns team.',
      messageEn: "The company is not a client of an accounting firm you are in, or you can only read it. The link to the client is sent by the firm's team.",
    }
  }
  return { teamId: pair.team_id, companyId: pair.company_id, userId: ctx.userId }
}

export const clientLinksSend = defineOperation({
  id: 'client-links.send',
  kind: 'write',
  scope: 'companies:write',
  // An email to the client's representative cannot be taken back; a newer
  // link ends this one.
  risk: 'medium',
  reversible: false,
  docs: {
    summary: "Send the client company's representative one link that connects the company without an Accounted account.",
    description:
      `Makes a link, valid ${CLIENT_LINK_TTL_DAYS} days, to /anslut/<token> for the client company in the path and mails it to email, as Skicka länk on Klienter does. The person identifies once with BankID, answers the firm's question about politically exposed positions, and connects the bank, appoints the app as ombud at Skatteverket and activates Kivra, each signed with BankID at the bank, Skatteverket and Kivra. steps says what the link asks for; left out, every step the company still needs. A newer link to the company ends the earlier ones. Reminders follow 3 and 7 days after sending, and the sender gets an email when everything is done. The URL is answered for the firm to pass on when the mail did not go out. Dry-runnable: the dry run answers the steps a link would ask for and makes none.`,
    useWhen: "A firm's own portal or system onboards a client and wants the client's representative to connect the company in one go.",
    doNotUseFor:
      'Connecting the bank alone for a company you are an admin of (POST /bank-feed/invites gives a bank link without the rest), or a company that is not a client of your firm (FORBIDDEN).',
    pitfalls: [
      "The company in the path is the client: the key's user must be in the firm's team the client belongs to and may not only read it (FORBIDDEN otherwise).",
      'bank and kivra are asked for only when the key\'s user is an owner or admin of the client company; otherwise they are left out of the link, chosen or not.',
      'A step that cannot be offered for the company here (the bank feed not switched on, an enskild firma for Kivra) is left out. Nothing left: 409 CLIENT_LINK_NOTHING_TO_ASK.',
      'The URL carries the credential: hand it to the client\'s representative only. Like every write\'s answer, it is kept with the Idempotency-Key for 24 hours so a retry gets the same link.',
      `At most ${CLIENT_LINK_SENDS_PER_DAY} links per client company in 24 hours, from every door together (429 RATE_LIMITED).`,
    ],
    example: {
      request: { email: 'anna@exempel.se', steps: ['kyc', 'bank', 'skatteverket', 'kivra'] },
      response: {
        data: {
          url: 'https://app.accounted.se/anslut/…',
          expires_at: '2027-01-15T10:00:00Z',
          email_sent: true,
          steps: ['kyc', 'bank', 'skatteverket', 'kivra'],
        },
        meta: META,
      },
    },
  },
  input: SendClientLinkSchema.extend({
    email: SendClientLinkSchema.shape.email.describe("The client's representative's email address."),
    steps: SendClientLinkSchema.shape.steps.describe(`What to ask for, any of ${CLIENT_LINK_STEPS.join(', ')} (kyc = the question about politically exposed positions). Left out: what the company still needs.`),
    note: SendClientLinkSchema.shape.note.describe('A line from the firm in the mail, at most 500 characters.'),
  }),
  output: z.object({
    url: z.string().nullable().describe('The link; null on a dry run.'),
    expires_at: z.string().nullable(),
    email_sent: z.boolean(),
    steps: z.array(z.enum(CLIENT_LINK_STEPS)),
  }),
  errorCodes: ['FORBIDDEN', 'VALIDATION_ERROR', 'CLIENT_LINK_NOTHING_TO_ASK', 'RATE_LIMITED', 'SANDBOX_BLOCKED'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/client-links' },
  run: async (ctx, input, { dryRun }) => {
    const scope = await clearedScope(ctx)
    if ('ok' in scope) return scope
    const sent = await sendClientLink(ctx.supabase, ctx.supabase, scope, input, ctx.log, { dryRun })
    if (!sent.ok) return { ok: false, code: sent.code, ...(sent.details ? { details: sent.details } : {}) }
    return dryRun ? { ok: true, dryRun: true, preview: sent.data } : { ok: true, data: sent.data, created: true }
  },
})
