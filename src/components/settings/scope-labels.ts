import { ALL_SCOPES, SCOPE_GROUPS, scopeSatisfied, type ApiKeyScope, type ScopeGroup } from '@/lib/auth/scope-catalog'

/**
 * How API-key scopes are named in settings (namespace settings_api_keys).
 * Shared by the scope picker for a new key (ApiKeysPanel) and the
 * permission summary on a connection row (McpConnectionsPanel), so a scope
 * reads the same where it is granted and where it is shown afterwards.
 */

/** i18n key for a scope card: `scope_<domain>_<verb>`. */
export const scopeLabelKey = (scope: ApiKeyScope) => `scope_${scope.replace(':', '_')}`

/** i18n key for a group heading: `group_<domain>`. */
export const groupLabelKey = (group: ScopeGroup) => `group_${group.domain}`

/** Verb of a scope card label ("Skriv: skapa ..." -> "Skriv"). */
export function scopeVerb(label: string): string {
  const sepIdx = label.indexOf(': ')
  return sepIdx > 0 ? label.slice(0, sepIdx) : label
}

/**
 * The scopes a key has, per group, in the picker's order: held, or included
 * in a broader scope it holds (scopeSatisfied, the rule hasScope applies to
 * every door), so this list, missingScopeGroups and scopeCoverage add up.
 * Groups the key has nothing in are left out, and so is any stored scope the
 * catalogue no longer knows: there is no label to show for it.
 */
export function grantedScopeGroups(
  scopes: readonly string[],
): { group: ScopeGroup; scopes: ApiKeyScope[] }[] {
  return SCOPE_GROUPS.flatMap((group) => {
    const granted = group.scopes.filter((scope) => scopeSatisfied(scopes, scope))
    return granted.length > 0 ? [{ group, scopes: granted }] : []
  })
}

/**
 * The scopes a key lacks, per group, in the picker's order: every catalogue
 * scope it neither holds nor gets through a broader scope it holds
 * (scopeSatisfied, the rule hasScope applies to every door). A key keeps the
 * scopes it was made with, so when the catalogue grows an old key falls
 * behind; this is what it lacks. A narrow scope added under one the key
 * already holds (transactions:bank_invite under transactions:write) is not
 * missing: every door it opens is open to the key already.
 */
export function missingScopeGroups(
  scopes: readonly string[],
): { group: ScopeGroup; scopes: ApiKeyScope[] }[] {
  return SCOPE_GROUPS.flatMap((group) => {
    const missing = group.scopes.filter((scope) => !scopeSatisfied(scopes, scope))
    return missing.length > 0 ? [{ group, scopes: missing }] : []
  })
}

/**
 * How many of the catalogue's scopes a key has, held or included, out of how
 * many there are: the "36/37" on a connection row. Counted against
 * missingScopeGroups, so the count and the list of what is missing agree.
 */
export function scopeCoverage(scopes: readonly string[]): { held: number; total: number } {
  const missing = missingScopeGroups(scopes).reduce((n, { scopes: lacking }) => n + lacking.length, 0)
  return { held: ALL_SCOPES.length - missing, total: ALL_SCOPES.length }
}
