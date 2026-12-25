import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { Extension, ExtensionContext } from '@/lib/extensions/types'
import { isCompanyAdmin, requireWritePermission } from '@/lib/auth/require-write'
import { registerMailSearchService } from '@/lib/mail-search/service'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createLogger } from '@/lib/logger'
import { GmailSearchService } from './lib/search-service'
import { getMailboxAddress, NoGmailMailboxError } from './lib/gmail-client'
import { createOAuthFlow, verifyOAuthState } from './lib/crypto'
import {
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  getGoogleOAuthEnv,
  isGoogleMailConfigured,
  lacksGmailScope,
  revokeGoogleToken,
} from './lib/google-oauth'
import {
  SCOPE_MISSING,
  disconnect,
  findConnectionOwner,
  listConnections,
  saveConnection,
} from './lib/connections'
import { resolveCallbackOrigin } from '@/lib/auth/callback-origin'
import { isMailConnectEnabled } from './lib/connect-gate'
import { readerStatusOf, setReaderConsent } from './lib/mail-reader-state'
import { afterConsentChange, gmailPushEnabled, stopWatch } from './lib/mail-push'
import { companyFeatureOn } from '@/lib/company-features/rollout'
import { requireFlowInitiator } from '@/lib/auth/oauth-flow-binding'
import { resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import { createClient } from '@/lib/supabase/server'
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'

// Registered as soon as the extension loads, so the receipt hunt can search
// mail without core ever importing from @/extensions.
registerMailSearchService(new GmailSearchService())

const log = createLogger('mail-extension')

function jsonError(message: string, status = 500): Response {
  return NextResponse.json({ error: message }, { status })
}

/**
 * Connecting a mailbox changes what feeds underlag into the books, so a
 * viewer (read-only member) may not. The dispatcher only proves a session;
 * the role is checked here, the same rule withRouteContext's requireWrite
 * applies to the app's own routes. Disconnecting has its own rule
 * (DELETE /connections).
 */
async function refuseViewer(ctx: ExtensionContext): Promise<Response | null> {
  const check = await requireWritePermission(ctx.supabase, ctx.userId, { companyId: ctx.companyId })
  return check.ok ? null : check.response
}

/**
 * The start route's checks, repeated when Google redirects back: the connect
 * gate, the company being visible to the person (RLS hides an archived one),
 * and their role in it. Read through their own session, like the start.
 */
async function mayStillConnect(userId: string, companyId: string): Promise<boolean> {
  if (!isMailConnectEnabled(companyId)) return false
  const supabase = await createClient()
  const { data: company } = await supabase.from('companies').select('id').eq('id', companyId).maybeSingle()
  if (!company) return false
  const writer = await requireWritePermission(supabase, userId, { companyId })
  if (!writer.ok) log.warn('mail consent completed by someone who may no longer connect', { companyId })
  return writer.ok
}

/**
 * Connecting a mailbox new to the company is the consent to read its new
 * receipts and invoices automatically, while the company has the reader
 * (its mail_reader switch): the text beside "Koppla Gmail" says so before
 * Google is opened. Set as the switch on Vägar in sets it, by the person who
 * connected it, with its audit entry and the watch after it; the switch
 * stays, to turn it off. A mailbox connected again keeps the choice it had.
 * A failure never undoes the connection: the switch is still there.
 */
async function consentToReading(
  service: ReturnType<typeof createServiceClientNoCookies>,
  companyId: string,
  connectionId: string,
  userId: string,
): Promise<void> {
  if (!companyFeatureOn('mail_reader', companyId)) return
  try {
    const result = await setReaderConsent(service, { companyId, connectionId, userId, on: true, now: Date.now() })
    if (result !== 'ok') {
      log.warn('a new mailbox was connected without automatic reading', { companyId, connectionId, result })
      return
    }
    afterConsentChange(service, { companyId, connectionId, on: true })
  } catch (err) {
    log.warn('a new mailbox was connected without automatic reading', {
      companyId,
      connectionId,
      reason: err instanceof Error ? err.message : String(err),
    })
  }
}

const ConnectionId = z.string().uuid()

/** PUT /connections/reader: the consent to scheduled reading of one mailbox, on or off. */
const ReaderConsentBody = z.object({ id: z.string().uuid(), on: z.boolean() })

export const mailExtension: Extension = {
  id: 'mail',
  name: 'Brevlådor',
  version: '0.1.0',
  sector: 'general',

  apiRoutes: [
    // Start the consent flow. Returns the URL rather than redirecting so the
    // caller can open it in a deliberate, user-gesture tab.
    {
      method: 'POST',
      path: '/oauth/start',
      handler: async (request, ctx) => {
        const refused = await refuseViewer(ctx)
        if (refused) return refused
        if (!isGoogleMailConfigured()) return jsonError('provider_not_configured', 400)
        // Withheld while Google's scope review is open; see connect-gate.ts.
        if (!isMailConnectEnabled(ctx.companyId)) return jsonError('connect_disabled', 403)
        try {
          const url = new URL(request.url)
          const origin = resolveCallbackOrigin(url.origin)
          // The redirect URI stays canonical (registered with Google); the
          // host the consent starts on (the app or a brand domain) is sealed
          // in the state for the callback to send the browser back to.
          const startedOn = await resolveRequestAppOrigin(request, { onLookupFailure: 'canonical' })
          const { state, codeChallenge } = createOAuthFlow(ctx.userId, ctx.companyId, startedOn)
          const env = getGoogleOAuthEnv(origin)
          return NextResponse.json({ url: buildAuthorizationUrl(env, state, codeChallenge) })
        } catch (err) {
          ctx.log.error('mail oauth start failed', err)
          return jsonError(err instanceof Error ? err.message : 'Could not start OAuth', 500)
        }
      },
    },

    // Google redirects here after consent. Registered in the Google console as
    // an authorised redirect URI: the `mail` slug and this path are pinned and
    // must never be renamed without re-registering.
    {
      method: 'GET',
      path: '/oauth/callback',
      skipAuth: true,
      handler: async (request) => {
        const url = new URL(request.url)
        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        const error = url.searchParams.get('error')
        const verified = state ? verifyOAuthState(state) : null
        // Google redirects to the canonical host, which carries no session
        // for someone who started on a brand domain: every outcome lands on
        // the origin sealed in the state (the app or that brand domain), on
        // Vägar in, where the company's mailboxes are listed.
        const settingsUrl = `${verified?.origin ?? resolveCallbackOrigin(url.origin)}${WAYS_IN_HREF}`

        // The user declining is a normal outcome, not an error to shout about.
        if (error) return NextResponse.redirect(`${settingsUrl}?mail=denied`)
        if (!code || !state) return NextResponse.redirect(`${settingsUrl}?mail=invalid`)

        if (!verified) return NextResponse.redirect(`${settingsUrl}?mail=expired`)

        // The signed state proves the flow was started by verified.userId for
        // verified.companyId; it does not prove that the browser now finishing
        // it is that user. The grant is written for the state's user and
        // company with the service client, so without this check a victim
        // lured into approving a Google consent someone else started would
        // have THEIR mailbox attached to that someone's company. Checked
        // before the code exchange so a refused flow burns nothing.
        const initiator = await requireFlowInitiator(request, verified.userId, {
          flow: 'mail.oauth-callback',
          returnOrigin: verified.origin,
        })
        if (!initiator.ok) {
          // No session: sign in and the callback re-runs with the same code
          // and state (the state is stateless and still within its TTL). The
          // login is on the host the consent started on, where the session
          // lives, so it forwards straight back into the callback there.
          if (initiator.reason === 'no_session') return initiator.response
          return NextResponse.redirect(`${settingsUrl}?mail=mismatch`)
        }

        // Up to ten minutes pass between the start and this redirect, and the
        // grant is saved on the service role, so what the start route checked
        // is checked again for the company in the state: still open for new
        // consents, still a company this person can see (an archived one is
        // hidden by RLS), and still one they may write to.
        if (!(await mayStillConnect(verified.userId, verified.companyId))) {
          return NextResponse.redirect(`${settingsUrl}?mail=failed`)
        }

        try {
          const origin = resolveCallbackOrigin(url.origin)
          const env = getGoogleOAuthEnv(origin)
          const tokens = await exchangeCodeForTokens(env, code, verified.codeVerifier)
          // What Google granted decides, not what was asked for. Its consent
          // screen lets a person untick Gmail and still approve, and such a
          // grant used to be saved as an active mailbox that failed every
          // search, while this callback reported something unrelated because
          // the profile call below needs the scope too. Nothing is saved, and
          // the unused grant is revoked so it does not linger in the person's
          // Google account.
          if (lacksGmailScope(tokens.scopes)) {
            const revocation = await revokeGoogleToken(tokens.refreshToken ?? tokens.accessToken)
            log.info('refused a mail grant without the gmail scope', {
              revocation: revocation.outcome,
              status: revocation.status,
            })
            return NextResponse.redirect(`${settingsUrl}?mail=${SCOPE_MISSING}`)
          }
          if (!tokens.refreshToken) {
            return NextResponse.redirect(`${settingsUrl}?mail=no_refresh_token`)
          }
          // The address comes from Gmail's profile endpoint rather than an
          // id_token, so the consent screen asks for gmail.readonly alone.
          let email: string | null
          try {
            email = await getMailboxAddress(tokens.accessToken)
          } catch (error) {
            if (!(error instanceof NoGmailMailboxError)) throw error
            // Nothing to read with it: revoked like the grant without Gmail above.
            const revocation = await revokeGoogleToken(tokens.refreshToken)
            log.info('refused a mail grant for an account without gmail', { revocation: revocation.outcome, status: revocation.status })
            return NextResponse.redirect(`${settingsUrl}?mail=no_gmail`)
          }
          if (!email) {
            // Without the address we cannot tell two grants apart, and the
            // unique key depends on it.
            return NextResponse.redirect(`${settingsUrl}?mail=no_address`)
          }

          const service = createServiceClientNoCookies()
          const saved = await saveConnection(service, {
            companyId: verified.companyId,
            userId: verified.userId,
            provider: 'gmail',
            emailAddress: email,
            refreshToken: tokens.refreshToken,
            accessToken: tokens.accessToken,
            expiresAt: tokens.expiresAt,
            scopes: tokens.scopes,
          })
          // Google answered with a mailbox this company already reads: the
          // grant is refreshed, but nothing new was connected, and the page
          // says which one it was. The id, not the address, goes in the URL:
          // the page names the mailbox from its own list.
          if (saved.alreadyActive) {
            return NextResponse.redirect(`${settingsUrl}?mail=already_connected&connection=${encodeURIComponent(saved.id)}`)
          }
          if (saved.created) await consentToReading(service, verified.companyId, saved.id, verified.userId)
          return NextResponse.redirect(`${settingsUrl}?mail=connected`)
        } catch (error) {
          // The page says the connection failed; the log says why.
          log.warn('mail connect callback failed', { companyId: verified.companyId, error: error instanceof Error ? error.message : String(error) })
          return NextResponse.redirect(`${settingsUrl}?mail=failed`)
        }
      },
    },

    // What this company has connected. Safe projection only: never tokens.
    {
      method: 'GET',
      path: '/connections',
      handler: async (_request, ctx) => {
        const service = createServiceClientNoCookies()
        const connections = await listConnections(service, ctx.companyId, ctx.userId)
        const data = {
          connections,
          configured: isGoogleMailConfigured(),
          // Whether this company may start a NEW consent right now. Listing
          // and disconnecting existing mailboxes never depend on it.
          connectEnabled: isMailConnectEnabled(ctx.companyId),
        }
        // The scheduled reader (lib/mail-reader.ts) exists for this company
        // only while its mail_reader switch is on; off, the answer is exactly
        // what it was before the reader, and its columns are not read.
        if (!companyFeatureOn('mail_reader', ctx.companyId)) return NextResponse.json({ data })
        const status = await readerStatusOf(service, ctx.companyId, connections.map((c) => c.id))
        return NextResponse.json({
          data: {
            ...data,
            readerAvailable: true,
            connections: connections.map((c) => ({ ...c, reader: status.get(c.id) ?? null })),
          },
        })
      },
    },

    // The consent to scheduled reading of one mailbox: given or taken back
    // by the person who connected it, and nobody else. Only while the
    // company's mail_reader switch is on. Taking it back is open to that
    // person whatever their role now; giving it needs a writing role.
    {
      method: 'PUT',
      path: '/connections/reader',
      viewerMay: true,
      handler: async (request, ctx) => {
        const parsed = ReaderConsentBody.safeParse(await request.json().catch(() => null))
        if (!parsed.success) return jsonError('invalid_body', 400)
        if (!companyFeatureOn('mail_reader', ctx.companyId)) return jsonError('reader_disabled', 403)
        if (parsed.data.on) {
          const refused = await refuseViewer(ctx)
          if (refused) return refused
        }
        const service = createServiceClientNoCookies()
        const result = await setReaderConsent(service, {
          companyId: ctx.companyId,
          connectionId: parsed.data.id,
          userId: ctx.userId,
          on: parsed.data.on,
          now: Date.now(),
        })
        if (result === 'not_found') return jsonError('not_found', 404)
        if (result === 'not_owner') return jsonError('not_owner', 403)
        // Mail push (lib/mail-push.ts): the watch follows the consent, after
        // the answer. Nothing while GMAIL_PUSH_ENABLED is off.
        afterConsentChange(service, { companyId: ctx.companyId, connectionId: parsed.data.id, on: parsed.data.on })
        return NextResponse.json({ data: { consented: parsed.data.on } })
      },
    },

    {
      method: 'DELETE',
      path: '/connections',
      // The handler decides the role: the grant's owner may always take their
      // own access away, anyone else needs owner or admin.
      viewerMay: true,
      handler: async (request, ctx) => {
        const id = new URL(request.url).searchParams.get('id')
        if (!id) return jsonError('missing_id', 400)
        // A malformed id would otherwise reach the database as a cast error
        // and come back as a 500.
        if (!ConnectionId.safeParse(id).success) return jsonError('invalid_id', 400)
        const supabase = createServiceClientNoCookies()
        const connection = await findConnectionOwner(supabase, ctx.companyId, id)
        if (!connection) return jsonError('not_found', 404)
        // Disconnecting only ever reduces access, so the person whose grant
        // it is may always do it, whatever their role now. Anyone else needs
        // to run the company: a colleague's mailbox is not a plain member's
        // to cut off.
        if (connection.connectedBy !== ctx.userId && !(await isCompanyAdmin(ctx.supabase, ctx.companyId))) {
          return jsonError('disconnect_not_allowed', 403)
        }
        // Mail push: the watch is stopped while the grant can still ask for
        // it; disconnect revokes the grant. A failure never keeps anyone
        // from disconnecting, and a watch left behind ends by itself.
        if (gmailPushEnabled()) {
          try {
            await stopWatch(supabase, { companyId: ctx.companyId, connectionId: id })
          } catch (err) {
            ctx.log.warn('mail watch not stopped before disconnect', {
              connectionId: id,
              reason: err instanceof Error ? err.message : String(err),
            })
          }
        }
        await disconnect(supabase, ctx.companyId, id, ctx.userId)
        return NextResponse.json({ data: { disconnected: true } })
      },
    },
  ],
}
