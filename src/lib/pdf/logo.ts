/**
 * A company logo made drawable by @react-pdf/renderer, for every PDF the
 * company issues (its invoices, and the self-billing invoices it issues in a
 * supplier's name).
 *
 * Why the logo needs resolving (issue #772: "Logotyp kommer inte med på
 * fakturor"): @react-pdf/renderer's <Image> only decodes JPG and PNG, but the
 * logo upload route and the `logos` storage bucket both accept SVG and WebP.
 * When the logo is an SVG/WebP, @react-pdf fails to decode it and *silently*
 * swallows the error (a console.warn inside a try/catch in its fetchImage step):
 * so the document renders fine but with no logo, and nothing surfaces.
 *
 * Fix: fetch the stored logo and re-encode it to a PNG data URL via sharp. This
 * makes the logo render regardless of the uploaded format and removes the
 * render-time dependency on a remote fetch succeeding inside @react-pdf.
 */

import { createLogger } from '@/lib/logger'
import { isUnsafeUrlError, readBodyWithCap, safeFetch } from '@/lib/http/safe-fetch'
import { LOGO_UPLOAD_MAX_BYTES } from '@/lib/invoices/branding-constants'

const logoLog = createLogger('invoice.logo')

// A company's logo is reused across every invoice render, and twice per send
// (preflight + final render), and once per invoice in recurring/batch loops:
// so cache the re-encoded result keyed by logo URL. Only successes are cached
// (with a short TTL); a transient fetch blip is retried on the next render
// rather than sticking around as a logo-less invoice. Bounded so a long-lived
// self-hosted process doesn't grow the map without limit.
const LOGO_CACHE_TTL_MS = 5 * 60 * 1000
const LOGO_CACHE_MAX = 50
const logoDataUrlCache = new Map<string, { dataUrl: string; at: number }>()

// The invoice draws a large logo at up to 290pt by 80pt, so 800px keeps it
// crisp in print (about 200 dpi) while bounding the embedded base64 payload.
const LOGO_MAX_PX = 800

// Bound the logo fetch so a slow or oversized response can't hang or balloon an
// invoice render. The upload route only ever writes Supabase `logos`-bucket
// URLs, but company members can PATCH `company_settings.logo_url` directly
// through PostgREST, so the stored value is tenant-controlled input that this
// server fetches: it goes through `safeFetch` (public address only, no
// redirects) unless it sits on the deployment's own storage origin.
const LOGO_FETCH_TIMEOUT_MS = 5_000

/**
 * What became of a stored logo URL:
 *   embedded: fetched, re-encoded, safe to hand to @react-pdf as a data URL
 *   refused:  the outbound URL guard said no (private address, non-http(s),
 *             redirect); the document renders without a logo
 *   failed:   transient or decode failure after the guard passed
 */
type LogoResolution =
  | { kind: 'embedded'; dataUrl: string }
  | { kind: 'refused' }
  | { kind: 'failed' }

// Coalesce concurrent renders of the same logo (preflight + final on a send, and
// every invoice in a recurring/batch loop) onto one in-flight fetch+encode
// instead of each doing the full round-trip before the first result is cached.
const logoInflight = new Map<string, Promise<LogoResolution>>()

/**
 * The origin the app's own Supabase storage lives on. Logos uploaded through
 * the app always resolve here, and on a self-hosted install this origin may
 * legitimately be a private address (a NAS on the LAN), so it is exempt from
 * the public-address check. Redirect refusal and the size cap still apply.
 */
function trustedLogoOrigins(): string[] {
  const raw = process.env.NEXT_PUBLIC_SUPABASE_URL
  if (!raw) return []
  try {
    return [new URL(raw).origin]
  } catch {
    // Unparseable NEXT_PUBLIC_SUPABASE_URL: no origin is trusted, every logo takes the public-address check (fails closed).
    return []
  }
}

function isTrustedLogoOrigin(logoUrl: string): boolean {
  try {
    return trustedLogoOrigins().includes(new URL(logoUrl).origin)
  } catch {
    // An unparseable logo URL is not trusted; safeFetch refuses it next.
    return false
  }
}

/**
 * Fetch a stored logo and re-encode it to a PNG data URL. Concurrent calls
 * for the same URL share a single in-flight request; only successes are
 * cached so a transient blip is retried on the next render.
 */
async function resolveLogoDataUrl(logoUrl: string): Promise<LogoResolution> {
  // Already embedded: nothing to fetch or convert.
  if (logoUrl.startsWith('data:')) return { kind: 'embedded', dataUrl: logoUrl }

  const cached = logoDataUrlCache.get(logoUrl)
  if (cached && Date.now() - cached.at < LOGO_CACHE_TTL_MS) {
    return { kind: 'embedded', dataUrl: cached.dataUrl }
  }

  const inflight = logoInflight.get(logoUrl)
  if (inflight) return inflight

  const work = encodeLogo(logoUrl)
  logoInflight.set(logoUrl, work)
  try {
    return await work
  } finally {
    // Only successes are cached (in encodeLogo); dropping the in-flight entry
    // here lets a transient failure be retried on the next render.
    logoInflight.delete(logoUrl)
  }
}

async function encodeLogo(logoUrl: string): Promise<LogoResolution> {
  let res: Response
  try {
    res = await safeFetch(
      logoUrl,
      { signal: AbortSignal.timeout(LOGO_FETCH_TIMEOUT_MS) },
      { trustedOrigins: trustedLogoOrigins() },
    )
  } catch (err) {
    if (isUnsafeUrlError(err)) {
      logoLog.warn('logo URL refused by outbound URL guard; rendering without logo', {
        reason: err.reason,
        detail: err.detail,
      })
      return { kind: 'refused' }
    }
    return { kind: 'failed' }
  }

  try {
    if (!res.ok) return { kind: 'failed' }

    // Declared Content-Length is checked before any byte is read, and the
    // stream is cut off at the cap in case the header lied or was absent.
    const input = await readBodyWithCap(res, LOGO_UPLOAD_MAX_BYTES)
    if (!input) return { kind: 'failed' }

    // SVGs must be rasterized at a higher density or sharp renders them at
    // their intrinsic (often tiny) pixel size and the result looks blurry.
    const contentType = res.headers.get('content-type') ?? ''
    const isSvg =
      /svg/i.test(contentType) ||
      input.subarray(0, 256).toString('utf8').trimStart().startsWith('<')

    // Lazy, isolated import: if sharp ever fails to load in a given runtime we
    // degrade instead of breaking invoice sending entirely.
    const { default: sharp } = await import('sharp')
    const png = await sharp(input, isSvg ? { density: 288 } : {})
      .resize({
        width: LOGO_MAX_PX,
        height: LOGO_MAX_PX,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .png()
      .toBuffer()

    const dataUrl = `data:image/png;base64,${png.toString('base64')}`

    // Refresh insertion order so eviction is LRU-ish, then bound the cache.
    logoDataUrlCache.delete(logoUrl)
    if (logoDataUrlCache.size >= LOGO_CACHE_MAX) {
      const oldest = logoDataUrlCache.keys().next().value
      if (oldest !== undefined) logoDataUrlCache.delete(oldest)
    }
    logoDataUrlCache.set(logoUrl, { dataUrl, at: Date.now() })
    return { kind: 'embedded', dataUrl }
  } catch (error) {
    logoLog.warn('logo could not be read or re-encoded; rendering without logo', { error })
    return { kind: 'failed' }
  }
}

/**
 * The logo URL to hand a PDF template: an embedded PNG data URL when the
 * stored logo could be fetched and re-encoded, null when there is none or the
 * outbound URL guard refused it.
 *
 * On a transient failure the original URL is kept only when it points at our
 * own storage origin (the pre-existing "never worse than before" fallback:
 * @react-pdf can still draw a PNG/JPEG from there). For any other origin the
 * logo is dropped instead: handing @react-pdf a remote URL means it fetches
 * it with a plain, redirect-following fetch, which is exactly the unguarded
 * request this module exists to prevent.
 */
export async function embeddableLogoUrl(logoUrl: string | null | undefined): Promise<string | null> {
  if (!logoUrl) return null
  const resolution = await resolveLogoDataUrl(logoUrl)
  if (resolution.kind === 'embedded') return resolution.dataUrl
  if (resolution.kind === 'refused') return null
  return isTrustedLogoOrigin(logoUrl) ? logoUrl : null
}
