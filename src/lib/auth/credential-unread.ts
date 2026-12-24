import { NextResponse } from 'next/server'
import { dbError } from '@/lib/errors/db-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'

/**
 * A key, a token or a link that could not be READ is not one that is wrong.
 *
 * supabase-js does not throw: a database that is down, restarting or too slow
 * answers { data: null, error }, and so does a gateway page in its place. A
 * door that looks at the missing row alone says that the key is invalid or
 * the link used up, and is believed: the client throws away a key that works,
 * the person asks for a new link.
 *
 * So the error is looked at first. The door stays closed, says that it could
 * not check and when to try again, and says it in the same words whatever was
 * presented, since nothing is known of it yet. An API key is answered by
 * validateApiKey (./api-keys.ts keyUnread) and a public page by
 * StandaloneLinkUnread; the other doors use the forms below. All name the
 * same wait, the one TRANSIENT_ERROR holds in the error registry.
 */

const retryAfter = () => ({ 'Retry-After': String(getErrorEntry('TRANSIENT_ERROR')?.retryAfterSeconds) })

/**
 * What the reader of a link or a token throws when the read failed.
 * errorResponse() answers it 503 TRANSIENT_ERROR with Retry-After, in the
 * registry's words; what was read and why it failed are for the log.
 */
export function credentialUnread(what: string, cause: unknown): Error {
  return Object.assign(dbError(cause, `${what} could not be read`), { code: 'TRANSIENT_ERROR' })
}

/**
 * What an OAuth endpoint answers: 503 temporarily_unavailable (RFC 6749
 * section 4.1.2.1, RFC 7009 section 2.2.1). invalid_grant would make a client
 * drop its tokens, and server_error makes the MCP clients start a new sign-in
 * beside the grant they have. The description is printable ASCII (RFC 6749
 * section 5.2).
 */
export function temporarilyUnavailable(description: string): NextResponse {
  return NextResponse.json(
    { error: 'temporarily_unavailable', error_description: description },
    { status: 503, headers: retryAfter() },
  )
}

/** For a door whose errors are plain text: a calendar subscription, a file download. */
export function unreadTextResponse(): NextResponse {
  return new NextResponse('Temporarily unavailable, try again in a moment', { status: 503, headers: retryAfter() })
}
