import { NextResponse } from 'next/server'
import { dbError, isLastingFault } from '@/lib/errors/db-error'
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
 *
 * A fault that stays (isLastingFault) lets nobody in either and blames no key,
 * but it is ours: 500, and no wait is named.
 */

const retryAfter = () => ({ 'Retry-After': String(getErrorEntry('TRANSIENT_ERROR')?.retryAfterSeconds) })

/**
 * What the reader of a link or a token throws when the read failed.
 * errorResponse() answers it 503 TRANSIENT_ERROR with Retry-After (500
 * INTERNAL_ERROR for a fault that stays), in the registry's words; what was
 * read and why it failed are for the log.
 */
export function credentialUnread(what: string, cause: unknown): Error {
  return Object.assign(dbError(cause, `${what} could not be read`), {
    code: isLastingFault(cause) ? 'INTERNAL_ERROR' : 'TRANSIENT_ERROR',
  })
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

/**
 * The same for a read that failed, by its error. A fault that stays is
 * server_error: a client told to wait would wait for as long as the fault
 * lasts, and a new sign-in may take another way past it.
 */
export function unreadRfc6749Response(what: string, cause: unknown, next = 'Try again in a moment.'): NextResponse {
  if (!isLastingFault(cause)) return temporarilyUnavailable(`${what} could not be checked just now. ${next}`)
  return NextResponse.json({ error: 'server_error', error_description: `${what} could not be checked` }, { status: 500 })
}

/** For a door whose errors are plain text (a calendar subscription, a file download), by the read's error or credentialUnread's. */
export function unreadTextResponse(error: unknown): NextResponse {
  if (isLastingFault(error) || (error as { code?: unknown } | null)?.code === 'INTERNAL_ERROR') {
    return new NextResponse('Internal error', { status: 500 })
  }
  return new NextResponse('Temporarily unavailable, try again in a moment', { status: 503, headers: retryAfter() })
}
