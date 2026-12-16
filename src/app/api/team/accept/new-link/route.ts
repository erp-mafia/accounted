import { randomUUID } from 'node:crypto'
import { NextResponse, after } from 'next/server'
import { z } from 'zod'
import { validateBody } from '@/lib/api/validate'
import { clientNetwork } from '@/lib/auth/auth-route-helpers'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { sendNewLinkToInvitee } from '@/lib/company/invitee-new-link'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'
import { createServiceClient } from '@/lib/supabase/server'

/** The shape generateInviteToken() gives a token (lib/auth/invite-tokens.ts). */
const NewLinkSchema = z.object({
  token: z.string().regex(/^gnubok_inv_[A-Za-z0-9_-]{43}$/, 'Ogiltig inbjudan.'),
})

/** More than the people behind one network ask for in an hour; a script is stopped. */
const PER_NETWORK = { maxRequests: 20, windowMs: 60 * 60 * 1000 }

/**
 * POST /api/team/accept/new-link { token }
 * The expired invitation page asks for a new link, for company and byrå-team
 * invitations alike. The link is mailed to the address on the invitation.
 *
 * Public: the invited person usually has no account, and the old link is all
 * they hold. No session is read, so a request carries no one's authority.
 *
 * The answer is always the same and is made before the invitation is looked
 * up: the work runs in after(), once the answer has left. So neither the
 * answer nor the time it takes says whether a mail was sent, whether the link
 * is known or whether a limit was reached, and no address, link or token can
 * end up in it. (Opening the old link again does tell its holder whether it
 * was replaced: GET /api/team/accept no longer finds it.) What came of the
 * request is in the log, and a sent link is on the invitation for the inviter
 * to see (invitee_asked_for_link_at).
 *
 * Only a body that is not an invitation token at all is refused (400).
 */
export async function POST(request: Request) {
  const log = createLogger('team/accept/new-link', { requestId: randomUUID() })

  const validation = await validateBody(request, NewLinkSchema)
  if (!validation.success) return validation.response
  const { token } = validation.data

  after(async () => {
    try {
      const network = await checkRateLimit({
        prefix: 'invitation:new-link:network',
        identifier: clientNetwork(request),
        ...PER_NETWORK,
      })
      if (!network.ok) {
        log.info('invited person asked for a new link', { outcome: 'too_often_from_network' })
        return
      }
      await sendNewLinkToInvitee(createServiceClient(), request, token, log)
    } catch (err) {
      log.error('new invitation link request failed', toError(err))
    }
  })

  return NextResponse.json(
    { data: { status: 'received' } },
    { headers: { 'Cache-Control': 'private, no-store' } },
  )
}
