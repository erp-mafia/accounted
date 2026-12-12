import { IntlErrorCode, type IntlError } from 'next-intl'

/**
 * next-intl renders a missing key as its dotted path ("booking_why.origin_x") without failing.
 * This makes it visible: a console warning in the browser and, once per key per page load, a
 * line in the server log through the client telemetry sink (/api/log, kind i18n_missing_message).
 * Any other formatting error keeps next-intl's default console.error.
 */
const reported = new Set<string>()

export function missingMessageKey(error: Pick<IntlError, 'message'>): string {
  // Development: "MISSING_MESSAGE: Could not resolve `ns.key` in messages for locale `sv`."
  // Production builds drop the sentence but keep the path: "MISSING_MESSAGE: ns.key (sv)".
  return /`([^`]+)`/.exec(error.message)?.[1]
    ?? /^MISSING_MESSAGE: (\S+) \([^)]*\)$/.exec(error.message)?.[1]
    ?? error.message.slice(0, 200)
}

export function reportIntlError(error: IntlError): void {
  if (error.code !== IntlErrorCode.MISSING_MESSAGE) {
    console.error(error)
    return
  }
  const key = missingMessageKey(error)
  if (reported.has(key)) return
  reported.add(key)
  console.warn(`[i18n] missing message: ${key}`)
  try {
    if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return
    const body = JSON.stringify({ kind: 'i18n_missing_message', message: `missing message ${key}`, extra: { key, path: typeof location === 'undefined' ? null : reportablePath(location.pathname) } })
    navigator.sendBeacon('/api/log', new Blob([body], { type: 'application/json' }))
  } catch { /* Telemetry is best-effort. */ }
}

/**
 * The page a missing key was met on, with every segment that may carry a value (a link token, a
 * record id) replaced by `:param`: a /payslip/<token> or /betala/<token> link authenticates whoever
 * holds it, and the log must never hold one. Only short route words stay.
 */
export function reportablePath(pathname: string): string {
  return pathname.split('/').map((segment) =>
    segment === '' || /^[a-z][a-z-]{0,39}$/.test(segment) || /^[a-z][a-z0-9-]{0,15}$/.test(segment) ? segment : ':param',
  ).join('/')
}

/** Test seam: forget what was reported. */
export function resetReportedMissingMessages(): void { reported.clear() }
