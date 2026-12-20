/**
 * The company a request acts in, told to the database on every request a
 * session client makes.
 *
 * Row security admits a session's writes in its active company, which the
 * database reads again for each statement (current_active_company_id()). There
 * is one active company per person, shared by every tab, so work of many
 * statements is cut off when the person switches company in another tab while
 * it runs. A client that carries this header keeps acting in the company it
 * names (migration 20261220171500).
 *
 * The header moves nothing but the active company. The client is still the
 * person's own session: auth.uid(), the role and the JWT are theirs, every
 * policy applies, and the records that read them (committed_by,
 * committed_auth_uid) name the person. The database honours it only for a
 * company the person is a member of, and asks that again for each statement:
 * a membership taken away meanwhile admits nothing more, in any company.
 *
 * Sent to PostgREST, which hands request headers to the transaction. Storage's
 * policies ask for a membership, never for the active company. An older
 * database ignores the header.
 */
import { isPostgrestRequest } from './actor-header'

/** The header the database reads (lower case, as it stands in request.headers). */
export const COMPANY_HEADER = 'x-accounted-company'

/** A fetch for supabase-js (global.fetch) that names `companyId` on every PostgREST request. */
export function withCompanyHeader(companyId: string, base?: typeof fetch): typeof fetch {
  return (input, init) => {
    const send = base ?? globalThis.fetch
    if (!isPostgrestRequest(input)) return send(input, init)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set(COMPANY_HEADER, companyId)
    return send(input, { ...init, headers })
  }
}
