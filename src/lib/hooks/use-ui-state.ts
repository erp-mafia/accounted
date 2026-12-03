'use client'

import useSWR from 'swr'
import { REFERENCE_SWR_OPTIONS } from '@/lib/reference-data/hooks'
import { USER_UI_STATE_KEY } from '@/lib/reference-data/keys'
import { createClient } from '@/lib/supabase/client'
import type { UserUiState } from '@/types'

/**
 * Client-side read of user_preferences.ui_state (nav folds, split-button
 * last-used modes). RLS scopes the select to the caller's own row. Pages
 * use this to seed SplitButton's initial mode; writes go through
 * lib/ui-state/client (POST /api/user/ui-state).
 *
 * Errors (including a not-yet-migrated ui_state column) degrade to an
 * empty state: the UI falls back to its defaults.
 */
export function useUiState() {
  const { data, mutate } = useSWR<UserUiState>(USER_UI_STATE_KEY, async () => {
    const supabase = createClient()
    const { data: row } = await supabase
      .from('user_preferences')
      .select('ui_state')
      .maybeSingle()
    return (row?.ui_state as UserUiState) ?? {}
  }, REFERENCE_SWR_OPTIONS)

  // mutate: a page that stores a choice puts it in the cache too, so coming
  // back to the page within the dedupe window shows it.
  return { uiState: data, loaded: data !== undefined, mutate }
}
