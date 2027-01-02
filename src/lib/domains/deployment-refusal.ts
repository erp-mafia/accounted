import { NextResponse } from 'next/server'
import { usesForbiddenWhiteLabelBackend } from '@/lib/domains/production-white-label-backend'
import type { Logger } from '@/lib/logger'

// Both refusals below flag their record `alert: true`, and from the proxy that
// flag pages nobody: the observability sink is only ever registered by
// lib/init.ts, which middleware must not call (it would drag the extension
// registry and the analytics client into the middleware bundle). The flag stays
// as the record's intent; the rule that turns one of these lines into an alert
// is configured on the hosting side, matching the stable `operation` field of
// the emitted JSON.

/**
 * Empty, non-cacheable 503. The body stays empty on purpose: the deployment is
 * already known to be wired wrong, so the response must not echo a hostname, a
 * backend URL or a credential back to whoever asked.
 */
function serviceUnavailable(): NextResponse {
  return new NextResponse(null, {
    status: 503,
    headers: {
      'Cache-Control': 'no-store',
    },
  })
}

/**
 * Whether a build-time public value never made it into the bundle: absent,
 * empty, or still the `__NEXT_PUBLIC_*__` sentinel the Dockerfile bakes in and
 * docker-entrypoint.sh substitutes at container start. Mirrors the check in
 * lib/supabase/client.ts.
 *
 * Takes the value as an argument rather than reading process.env itself: an
 * in-place comparison of a NEXT_PUBLIC_* var is constant-folded at build time
 * and erases the sentinel the entrypoint needs to find. See
 * lib/env/public-flags.ts.
 */
function isMissingPublicValue(value: string | undefined): boolean {
  return !value || value.startsWith('__')
}

/**
 * The Supabase env vars every request needs, by name, or an empty list when the
 * deployment is configured.
 *
 * Static property reads, never a `process.env[name]` loop: Next.js substitutes
 * only literal references at build time, so a dynamic lookup would report a
 * healthy deployment as unconfigured and 503 every request on every path.
 */
function missingSupabaseEnv(): string[] {
  const missing: string[] = []

  if (isMissingPublicValue(process.env.NEXT_PUBLIC_SUPABASE_URL)) {
    missing.push('NEXT_PUBLIC_SUPABASE_URL')
  }
  if (isMissingPublicValue(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)) {
    missing.push('NEXT_PUBLIC_SUPABASE_ANON_KEY')
  }

  return missing
}

/**
 * The answer of a deployment that must not serve `hostname` at all, or null
 * when it may: it has no Supabase configuration, or it is a customer's host on
 * a backend that is not production. One error record says which.
 *
 * The proxy asks on every path its matcher covers. A route the matcher leaves
 * out (PROXY_MATCHER_EXCLUSIONS in lib/security/csp.ts) that reaches the
 * backend asks for itself: without it a miswired deployment would check an API
 * key against the wrong database and tell its owner the key is revoked.
 */
export function deploymentRefusal(hostname: string, log: Pick<Logger, 'error'>): NextResponse | null {
  const missingEnv = missingSupabaseEnv()
  if (missingEnv.length > 0) {
    log.error('Refused request without Supabase configuration', {
      alert: true,
      operation: 'supabase_env_missing',
      requestHostname: hostname,
      missing: missingEnv,
    })

    return serviceUnavailable()
  }

  if (
    usesForbiddenWhiteLabelBackend(hostname, process.env.NEXT_PUBLIC_SUPABASE_URL, {
      customDomainHosts: process.env.PRODUCTION_CUSTOM_DOMAIN_HOSTS,
      vercelProjectId: process.env.VERCEL_PROJECT_ID,
    })
  ) {
    // Renamed from 'Blocked production white-label host from staging backend'.
    // The guard asserts the production project rather than naming one
    // forbidden project, so the staging project, a third project and a backend
    // URL the build cannot parse all land here. `operation` is unchanged: it is
    // what a hosting-side alert rule matches on.
    log.error('Blocked production white-label host from a non-production backend', {
      alert: true,
      operation: 'white_label_backend_guard',
      requestHostname: hostname,
      backendClassification: 'non_production',
    })

    return serviceUnavailable()
  }

  return null
}
