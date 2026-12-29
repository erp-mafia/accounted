/**
 * The pages a person's own AI built for them, linked on Hem (lib/env/
 * hem-overview-switch.ts). A page is an artifact in Claude: Accounted keeps
 * its name and its link, per person and company (user_preferences.ui_state.
 * hem_pages), and never what it shows. Pure and browser-safe.
 */
import type { UserUiState } from '@/types'

/** How many pages one person links per company: every page load carries them. */
export const HEM_PAGES_MAX = 12
export const HEM_PAGE_TITLE_MAX = 60
export const HEM_PAGE_URL_MAX = 500

export interface HemPage {
  title: string
  url: string
}

/** Where Claude serves an artifact: the person's own, a shared one, and a published one. */
const PAGE_PATH = /^\/(?:code\/)?(?:public\/)?artifacts?\/[^/]+/

/**
 * The link as it is stored, or null when it is not a page in Claude. Only
 * claude.ai over https, with no sign-in, port, query or fragment kept: the
 * row on Hem opens it, so it must never lead anywhere else.
 */
export function hemPageUrl(input: string): string | null {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    // Not an address at all: the same answer as an address that is not a page in Claude.
    return null
  }
  if (url.protocol !== 'https:' || url.hostname !== 'claude.ai' || url.port || url.username || url.password) return null
  if (!PAGE_PATH.test(url.pathname)) return null
  const stored = `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  return stored.length <= HEM_PAGE_URL_MAX ? stored : null
}

/** The person's pages for the company; a stored link that is no longer accepted is left out. */
export function storedHemPages(uiState: Pick<UserUiState, 'hem_pages'> | null | undefined, companyId: string): HemPage[] {
  return (uiState?.hem_pages?.[companyId] ?? []).filter((page) => hemPageUrl(page.url) === page.url)
}

/**
 * One change to the list. It is what a save sends, never the list itself: two
 * tabs, or two devices, then keep each other's pages.
 */
export type HemPageChange = { add: HemPage } | { remove: string }

export function withHemPageChange(pages: readonly HemPage[], change: HemPageChange): HemPage[] {
  return 'add' in change ? withHemPage(pages, change.add) : pages.filter((page) => page.url !== change.remove)
}

/** The list with the page added; one linked before keeps its place and takes the new name. */
export function withHemPage(pages: readonly HemPage[], page: HemPage): HemPage[] {
  return pages.some((other) => other.url === page.url)
    ? pages.map((other) => (other.url === page.url ? page : other))
    : [...pages, page]
}
