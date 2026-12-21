/**
 * The settings page the gear reopens: the section a person last had open,
 * so Inställningar does not start over on Företagsuppgifter every time. The
 * first time, and in byrå scope, the gear opens its usual page.
 *
 * Kept in the browser (localStorage), per person and device: it is a
 * convenience, never a setting, and a stale entry only opens a page the
 * person can open anyway (each settings page checks its own access).
 */

export const LAST_SETTINGS_STORAGE_KEY = 'accounted.settings.last-page'

/**
 * The path worth reopening for a settings URL, or null: a top-level settings
 * page (/settings/<section>), without its query, outside byrå scope. Byrå
 * scope has its own landing (the cockpit's Inställningar opens it), and a
 * query is a one-time flow (a bank link, a return from a provider).
 */
export function settingsPathToRemember(pathname: string, search: string): string | null {
  const section = /^\/settings\/([a-z][a-z-]*)$/.exec(pathname)?.[1]
  if (!section) return null
  if (new URLSearchParams(search).get('ctx') === 'byra') return null
  return `/settings/${section}`
}

/** The remembered path, or null when none is stored or the browser blocks storage. */
export function readLastSettingsPath(): string | null {
  try {
    const value = window.localStorage.getItem(LAST_SETTINGS_STORAGE_KEY)
    return value && settingsPathToRemember(value, '') === value ? value : null
  } catch {
    // Storage blocked: nothing remembered, the gear opens its usual page.
    return null
  }
}

/** Remember a settings page; a browser that blocks storage keeps the usual landing. */
export function writeLastSettingsPath(path: string): void {
  try {
    window.localStorage.setItem(LAST_SETTINGS_STORAGE_KEY, path)
  } catch {
    // Storage blocked: the gear opens Företagsuppgifter, as before.
  }
}
