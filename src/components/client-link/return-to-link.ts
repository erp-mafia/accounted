'use client'

/**
 * The way back to a client connect link (/anslut/<token>) from a flow the
 * link sends the person through in the same tab: the bank consent on
 * /koppla/<token>, which may itself pass through the bank's own page. The
 * link page keeps its own path in sessionStorage before it leaves (the tab's
 * storage survives the bank's redirect); the flow reads it when it is done.
 * Only an /anslut/ path on this origin is ever followed.
 */
const KEY = 'accounted:client-link-return'
const MAX_AGE_MS = 2 * 60 * 60 * 1000

export function rememberClientLinkReturn(path: string): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify({ path, at: Date.now() }))
  } catch {
    // Storage blocked: the person reopens the link from the mail.
  }
}

/** The link page to go back to, or null when the flow was not opened from one. */
export function clientLinkReturnPath(): string | null {
  try {
    const raw = window.sessionStorage.getItem(KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { path?: unknown; at?: unknown }
    if (typeof parsed.path !== 'string' || typeof parsed.at !== 'number') return null
    if (Date.now() - parsed.at > MAX_AGE_MS) return null
    return /^\/anslut\/[A-Za-z0-9_-]{43}$/.test(parsed.path) ? parsed.path : null
  } catch {
    // Storage blocked or a value that does not parse: no way back is kept, and
    // the flow ends on its own page as it does when opened from a mail.
    return null
  }
}

export function forgetClientLinkReturn(): void {
  try {
    window.sessionStorage.removeItem(KEY)
  } catch {
    // Nothing kept.
  }
}
