'use client'

import { useEffect } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import {
  LIST_SEARCH_KEY,
  listViewHref,
  listViewQuery,
  type ListViewKeys,
} from '@/lib/navigation/list-view-query'

/**
 * How long the search text rests before the address takes it: the address is
 * written once per search, not once per keystroke.
 */
const SEARCH_SETTLE_MS = 300

/**
 * The address follows a client-side list's view (lib/navigation/list-view-query.ts):
 * `keys` are rewritten in the query and every other parameter stays. The
 * History API with no state of its own, which Next keeps in step with
 * useSearchParams: no navigation and no server render per search, tab or
 * sort, the way the verifikat list does it (JournalEntryList).
 *
 * The list reads its view from the address once, when it opens
 * (readListSearch, readListSort); this hook is the other direction.
 *
 * Returns the list's own address with the view in it, the path and the view
 * keys only: what the list hands to its list context, so a record's link
 * back opens the list as it was.
 */
export function useListViewAddress(listPath: string, keys: ListViewKeys): string {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const currentQuery = searchParams.toString()
  const wantedQuery = listViewQuery(currentQuery, keys)
  const searchPending = (keys[LIST_SEARCH_KEY] ?? '').trim() !== (searchParams.get(LIST_SEARCH_KEY) ?? '')

  useEffect(() => {
    if (pathname !== listPath || wantedQuery === currentQuery) return
    const write = () => {
      // The write is for the address it was computed from. If the address
      // moved while the search text rested (a dialog's own parameter, another
      // page), the render that follows computes it again from where it is.
      if (window.location.pathname !== listPath) return
      if (new URLSearchParams(window.location.search).toString() !== currentQuery) return
      window.history.replaceState(null, '', listViewHref(listPath, wantedQuery))
    }
    if (!searchPending) {
      write()
      return
    }
    const handle = setTimeout(write, SEARCH_SETTLE_MS)
    return () => clearTimeout(handle)
  }, [listPath, pathname, currentQuery, wantedQuery, searchPending])

  return listViewHref(listPath, listViewQuery('', keys))
}
