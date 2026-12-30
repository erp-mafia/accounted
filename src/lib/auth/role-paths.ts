/**
 * Matching a request or a page against a role's allowlist of paths, where
 * `[id]` stands for a uuid segment. Shared by the roles that open only a list
 * of their own (invoicer-role.ts, attester-role.ts). Pure, no server imports:
 * the menu bundles it.
 */

/** How a role with a route allowlist reaches a route on it (withRouteContext). */
export type RoleRouteAccess = 'scoped' | 'session'

const UUID_SEGMENT = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'

function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split('[id]')
    .map((part) => part.replace(/[.*+?^${}()|\\]/g, '\\$&'))
    .join(UUID_SEGMENT)
  return new RegExp(`^${escaped}/?$`)
}

/** A matcher over `METHOD /api/path` keys: the access of the route a request is for, or null outside the list. */
export function routeMatcher(
  routes: Readonly<Record<string, RoleRouteAccess>>,
): (method: string, pathname: string) => RoleRouteAccess | null {
  const matchers = Object.entries(routes).map(([key, access]) => {
    const [method, path] = key.split(' ')
    return { method, regexp: patternToRegExp(path), access }
  })
  return (method, pathname) => {
    const upper = method.toUpperCase()
    return matchers.find((m) => m.method === upper && m.regexp.test(pathname))?.access ?? null
  }
}

/** A matcher over page paths. */
export function pageMatcher(pages: readonly string[]): (pathname: string) => boolean {
  const matchers = pages.map(patternToRegExp)
  return (pathname) => matchers.some((regexp) => regexp.test(pathname))
}
