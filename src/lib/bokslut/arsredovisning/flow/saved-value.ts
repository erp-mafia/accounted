/**
 * Whether a self-saving field's last edit still has to be saved (the Noter
 * and Förvaltningsberättelse steps, useSavedValue in notes-report-save.ts).
 *
 * While a save runs, what will be stored is the value that save carries, not
 * the one saved before it. So an edit back to the earlier value during the
 * save differs from what is on its way and is saved after it: compared with
 * the earlier value alone it would look saved, and the value on its way
 * would be the one kept.
 */
export function editNeedsSave<T>(
  last: T,
  committed: T,
  sending: { value: T } | null,
  same: (a: T, b: T) => boolean,
): boolean {
  return sending ? !same(sending.value, last) : !same(last, committed)
}
