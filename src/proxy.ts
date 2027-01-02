import type { NextRequest, NextResponse } from 'next/server'
import { deploymentRefusal } from '@/lib/domains/deployment-refusal'
import { createLogger } from '@/lib/logger'
import {
  CSP_NONCE_HEADER,
  buildContentSecurityPolicy,
  cspOriginsFromEnv,
  generateCspNonce,
  proxyOwnsContentSecurityPolicy,
} from '@/lib/security/csp'
import { updateSession } from '@/lib/supabase/middleware'

const log = createLogger('proxy')

/**
 * This request's Content-Security-Policy, or null for the document routes
 * whose policy stays with the headers() rules (lib/security/csp.ts).
 *
 * The nonce goes upstream twice: inside the forwarded
 * `content-security-policy` request header, where Next.js looks for it and
 * stamps it on every script it renders, and as `x-nonce` for the root layout
 * and the route handlers that render their own HTML page. Setting both on
 * `request.headers` (instead of a copy) is deliberate: updateSession forwards
 * the request with `NextResponse.next({ request })`, including after it
 * rewrites the auth cookies, so every response it builds carries them. Any
 * client-sent value of either header is overwritten here.
 */
function prepareContentSecurityPolicy(request: NextRequest): string | null {
  if (!proxyOwnsContentSecurityPolicy(request.nextUrl.pathname)) return null

  const nonce = generateCspNonce()
  const policy = buildContentSecurityPolicy({
    origins: cspOriginsFromEnv(),
    nonce,
    isDev: process.env.NODE_ENV === 'development',
  })
  request.headers.set(CSP_NONCE_HEADER, nonce)
  request.headers.set('content-security-policy', policy)
  return policy
}

export async function proxy(request: NextRequest) {
  const contentSecurityPolicy = prepareContentSecurityPolicy(request)
  const response = await handle(request)
  // On every response the proxy returns, redirects and 503s included: the
  // headers() rules deliberately carry no CSP for the paths the proxy owns,
  // so this is the only one the browser receives.
  if (contentSecurityPolicy) {
    response.headers.set('Content-Security-Policy', contentSecurityPolicy)
  }
  return response
}

async function handle(request: NextRequest): Promise<NextResponse> {
  // Ahead of everything, because everything below needs a Supabase client.
  // updateSession builds one with non-null assertions and @supabase/ssr throws
  // synchronously when either value is falsy: that throw escapes the Web
  // Handler and 500s every path the matcher covers, /login and /robots.txt
  // included, with no log line to find it by. Preview deployments built
  // without the vars stayed bricked that way for weeks.
  const refusal = deploymentRefusal(request.nextUrl.hostname, log)
  if (refusal) return refusal

  return await updateSession(request)
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - Static assets (images, scripts, manifest, icons, etc.)
     *
     * NOTE: `/api` is intentionally INCLUDED so the proxy can enforce the MFA
     * (AAL2) gate on cookie-authenticated API calls (updateSession short-
     * circuits API routes after that check: see lib/supabase/middleware.ts).
     *
     * `/rl` is the PostHog reverse-proxy prefix (rewrites in next.config.ts).
     * It MUST be excluded: middleware runs BEFORE next.config rewrites, so
     * without this updateSession() treats an ingestion POST as an unknown
     * protected path and 307s it to /login. That silently kills analytics on
     * every logged-out page and, because flags and asset loads still succeed
     * through the rewrite, the integration looks healthy while no events
     * arrive. Keep in sync with `api_host` in instrumentation-client.ts.
     *
     * `robots.txt` and `sitemap.xml` are excluded (anchored: the exact files
     * only) because crawlers fetch them anonymously, and through
     * updateSession() they were 307-bounced to /login on every host.
     * app/robots.ts serves the first; the second has no route and answers 404.
     *
     * The MCP endpoint (that exact path) is excluded because nothing here is
     * for it: its caller is an API key, never a cookie session, and the route
     * checks the key itself. Running the proxy cost every MCP call a function
     * invocation ahead of its own. On a miswired deployment the route checks
     * no key either (lib/domains/deployment-refusal.ts), and it caps the
     * request body, which Next does only where the proxy runs.
     *
     * The excluded alternatives must stay identical to
     * PROXY_MATCHER_EXCLUSIONS in lib/security/csp.ts (a test asserts it):
     * next.config.ts derives from it the paths that get the static CSP, so
     * a path added here without it would leave that path with no CSP at all.
     */
    '/((?!_next/static|_next/image|favicon.ico|\\.well-known|rl/|sw\\.js|sw-register\\.js|manifest\\.json|manifest\\.webmanifest|robots\\.txt$|sitemap\\.xml$|api/extensions/ext/mcp-server/mcp$|icons/|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|js|json)$).*)',
  ],
}
