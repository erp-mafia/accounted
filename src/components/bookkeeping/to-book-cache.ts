import { mutate } from 'swr'

/**
 * Att bokföra's read (use-to-book-rows.ts) is held in SWR's cache under keys
 * that start with this prefix, so the whole read can be dropped at once. A
 * small module of its own, so a page that only drops the read does not load
 * the read itself.
 */
export const TO_BOOK_CACHE_PREFIX = 'to-book:'

/** Whether an SWR key (a string, or an array headed by one) belongs to Att bokföra's read. */
export function isToBookCacheKey(key: unknown): boolean {
  const head = Array.isArray(key) ? key[0] : key
  return typeof head === 'string' && head.startsWith(TO_BOOK_CACHE_PREFIX)
}

/**
 * Drop Att bokföra's cached read, so the next screen that reads it reads the
 * rows as they are now. Bankrader books, matches and ignores bank rows
 * without that read, so each of its doors into the booking screen drops it
 * first: the screen then steps through the rows open now, never the ones
 * that were open when Att bokföra was last read. A dismissed supplier invoice
 * suggestion drops it too: the cached read would still offer the pair.
 *
 * With SWR's default revalidate the drop also clears the markers of a read
 * still running or just finished. Kept, they would make the next screen skip
 * its own read and then throw away the older one, as it began before the
 * drop, so that screen would never get the rows. Nothing on Bankrader reads
 * these keys, so no read starts here.
 */
export function forgetToBookRows(): void {
  void mutate(isToBookCacheKey, undefined)
}
