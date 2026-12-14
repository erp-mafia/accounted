/**
 * What a list showed when it last finished reading, for its next mount to
 * paint at once: Back from a record shows the list as it was, and the list
 * reads again behind the rows instead of starting from a skeleton.
 *
 * The same lifetime and keying as the shared SWR cache the registers render
 * from (lib/reference-data): module memory, one per tab, gone with the page
 * load. Signing out and switching company both leave with a full page load
 * (lib/auth/session-client.ts reloadTo, lib/company/switch-client.ts), and
 * the key carries the company id and the scope the rows were read for (the
 * fiscal year, the list's kind), so one company's or one year's rows never
 * seed another's list. One entry per list: a read under another key
 * replaces it.
 */

export interface LastRead<T> {
  /** What was kept under exactly this key; null for any other key or none. */
  get(key: string): T | null
  set(key: string, value: T): void
}

export function createLastRead<T>(): LastRead<T> {
  let kept: { key: string; value: T } | null = null
  return {
    get: (key) => (kept !== null && kept.key === key ? kept.value : null),
    set: (key, value) => {
      kept = { key, value }
    },
  }
}

/** The key for a company and the scope its rows were read for. */
export function lastReadKey(companyId: string, ...scope: string[]): string {
  return JSON.stringify([companyId, ...scope])
}
