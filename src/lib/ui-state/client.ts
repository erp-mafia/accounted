'use client'

import type { HemPageChange } from '@/lib/hem/pages'
import type { LookChange } from '@/lib/theme/look-record'
import type { UserUiState } from '@/types'

/** What a save sends: the changed keys. The look and the pages on Hem go as a change to them, not whole. */
type UiStatePatch = Partial<Omit<UserUiState, 'look' | 'hem_pages'>> & { look?: LookChange; hem_pages?: Record<string, HemPageChange> }

/**
 * Fire-and-forget persistence of a partial user_preferences.ui_state patch
 * (nav collapse/folds, split-button last-used modes). Cosmetic preference
 * data: a lost write self-corrects on the next change, so failures are
 * swallowed deliberately.
 */
export function persistUiState(patch: Partial<UserUiState>): void {
  void fetch('/api/user/ui-state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  }).catch(() => {}) // Cosmetic preference: a lost write self-corrects on the next change.
}

/**
 * Stores a ui_state patch and hands back the response, for a preference whose
 * refused save is shown and put back instead of swallowed (the favourite menu
 * rows, components/dashboard/use-nav-favorites.ts).
 */
export function saveUiState(patch: UiStatePatch): Promise<Response> {
  return fetch('/api/user/ui-state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
}

/**
 * Remember the last-used mode of a split button (ui_state.create_mode),
 * keyed per surface (e.g. 'bookkeeping' -> 'mall').
 */
export function rememberCreateMode(surface: string, mode: string): void {
  persistUiState({ create_mode: { [surface]: mode } })
}

/**
 * Resolve which split-button mode to show as primary on first render:
 * the persisted last-used mode when it's still one of the valid options,
 * otherwise the given fallback. Guards against stale persisted keys after
 * an option is renamed or removed.
 */
export function resolveInitialMode<T extends string>(
  uiState: UserUiState | undefined | null,
  surface: string,
  validKeys: readonly T[],
  fallback: T,
): T {
  const persisted = uiState?.create_mode?.[surface]
  if (persisted && (validKeys as readonly string[]).includes(persisted)) {
    return persisted as T
  }
  return fallback
}
