/**
 * What a list showed when the person opened one of its rows, for the list's
 * next mount to paint at once: Back from a record shows the list as it was,
 * and the list reads again behind the rows instead of starting from a
 * skeleton.
 *
 * Only while nothing changed:
 *   - the list keeps its rows when it is left for one of its records
 *     (isRecordPath), from a complete read with no read on its way, and its
 *     next mount takes them and clears the store, so they are used once; a
 *     row opened in a new tab, or a navigation that never happens, keeps
 *     nothing;
 *   - a record page clears it when it changes its record (its re-read of the
 *     record on screen, and every write that does not re-read), and when it
 *     is left for anything but its list or another of its records
 *     (keepsLastRead), where something may change that the rows do not hold;
 *   - a list above one page of its read is not kept: its full read takes long
 *     enough that old rows would stand for a while, and the memory is held
 *     for the life of the tab.
 *
 * The same lifetime and keying as the shared SWR cache the registers render
 * from (lib/reference-data): module memory, one per tab, gone with the page
 * load. Signing out and switching company both leave with a full page load
 * (lib/auth/session-client.ts reloadTo, lib/company/switch-client.ts), and
 * the key carries the company id and the scope the rows were read for (the
 * fiscal year, the list's kind), so one company's or one year's rows never
 * seed another's list. One entry per list.
 */

import { isUuid } from '@/lib/invariants/uuid'
import { PAGE_SIZE } from '@/lib/supabase/fetch-all'

export interface LastRead<T> {
  /** What was kept under exactly this key; null for any other key or none. */
  get(key: string): T | null
  /** Keeps `value` under `key` in place of what was kept; above the row cap nothing is kept. */
  set(key: string, value: T): void
  clear(): void
}

/**
 * `rows` says how many rows a value holds. The cap is one page of a list's
 * read (PAGE_SIZE, PostgREST's max-rows): a larger register paints its first
 * page before the rest arrives, and a list opened from memory would wait on
 * its whole read before its rows are replaced. Read when a value is kept, so
 * a test that mocks fetch-all without it still imports this module.
 */
export function createLastRead<T>(rows: (value: T) => number): LastRead<T> {
  let kept: { key: string; value: T } | null = null
  return {
    get: (key) => (kept !== null && kept.key === key ? kept.value : null),
    set: (key, value) => {
      kept = rows(value) > PAGE_SIZE ? null : { key, value }
    },
    clear: () => {
      kept = null
    },
  }
}

/** The key for a company and the scope its rows were read for. */
export function lastReadKey(companyId: string, ...scope: string[]): string {
  return JSON.stringify([companyId, ...scope])
}

/** Whether `pathname` is one record of a list (`recordBase`/<id>), not one of its other pages. */
export function isRecordPath(pathname: string, recordBase: string): boolean {
  const prefix = `${recordBase}/`
  return pathname.startsWith(prefix) && isUuid(pathname.slice(prefix.length))
}

/**
 * Whether a record page left for `pathname` keeps its list's last read: only
 * for the list itself (`listPaths`) or another of its records
 * (`recordBase`/<id>, the pager), the ways back to the list as it was. Any
 * other page (an editor, a credit note, another area) is where something may
 * change that the remembered rows do not hold.
 */
export function keepsLastRead(pathname: string, listPaths: readonly string[], recordBase: string): boolean {
  return listPaths.includes(pathname) || isRecordPath(pathname, recordBase)
}
