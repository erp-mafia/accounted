import type { GoTrueAuthSettings } from '@/lib/auth/gotrue-providers'
import { nativeAppScheme } from '@/lib/auth/oauth-allowlist'
import { safeReturnTo } from '@/lib/auth/safe-return-to'

/** The consent route a native app's sign-in passes through (app/api/mcp-oauth/authorize). */
const AUTHORIZE_PATH = '/api/mcp-oauth/authorize'

/** Any origin: `next` is a same-origin path, read against it only to split path and query. */
const PATH_BASE = 'https://sign-in.invalid'

/**
 * Whether this sign-in is on its way to a native app: the page's `next` is
 * the OAuth consent route with a `redirect_uri` on a native app's
 * private-use scheme (the `native_app` provider: nativeAppScheme in
 * lib/auth/oauth-allowlist.ts). `next` is the raw query value; it is
 * sanitized here the way the sign-in page sanitizes it (safeReturnTo).
 */
export function isNativeAppSignIn(next: string | null | undefined): boolean {
  const path = safeReturnTo(next, '')
  if (!path) return false
  const url = new URL(path, PATH_BASE)
  if (url.pathname !== AUTHORIZE_PATH) return false
  const redirectUri = url.searchParams.get('redirect_uri')
  return redirectUri !== null && nativeAppScheme(redirectUri) !== null
}

/**
 * The sign-in settings for this visit. On the way to a native app the
 * social providers (Google, Microsoft and the other GoTrue providers) are
 * left out: an app offering a third-party login service must offer Sign in
 * with Apple as well (Apple's App Review Guideline 4.8), and this page is
 * the app's sign-in sheet. E-mail and password, BankID and enterprise SSO
 * stay.
 */
export function authSettingsForSignIn(
  settings: GoTrueAuthSettings,
  next: string | null | undefined,
): GoTrueAuthSettings {
  return isNativeAppSignIn(next) ? { ...settings, providers: [] } : settings
}

/** The first `next` query value a page received (Next.js passes repeated params as an array). */
export function nextParam(searchParams: Record<string, string | string[] | undefined>): string | null {
  const value = searchParams.next
  return (Array.isArray(value) ? value[0] : value) ?? null
}
