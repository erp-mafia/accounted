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

/**
 * What leaving a typed field of the Företaget and Resultatdisposition steps
 * (useFieldDraft in the flow's fields.tsx) does with the value in it:
 *
 * - join: a save of that value is on its way, so its answer is waited for
 *   and nothing is sent twice ("Klar" right after the field was left).
 * - unchanged: it reads as the value stored, and no save is on its way.
 * - send: save it.
 *
 * Joining comes first: while a save is out its value reads as the stored
 * one, and the typed text has to stay until that save answers. Any other
 * value is sent while a save is out, the one stored before it too: what
 * lands is the value on its way (as editNeedsSave), and a page that shows
 * only what is stored (the one-page view's comparison figures) would
 * otherwise keep it. A value whose save was refused (`refused`) is sent
 * again even when it reads as stored: the page keeps showing what a save
 * sent while another save of the year is on its way (save-queue.ts),
 * refused or not.
 */
export type FieldCommit = 'join' | 'unchanged' | 'send'

export function fieldCommit<T>(typed: T, stored: T, sending: { value: T } | null, refused = false): FieldCommit {
  if (sending) return sending.value === typed ? 'join' : 'send'
  return typed === stored && !refused ? 'unchanged' : 'send'
}

/**
 * The text a typed field holds once the save of `sent` answered: none once
 * it is stored, so the field shows the stored value, unless more was typed
 * meanwhile; all of it when the save was refused, so nothing typed is lost.
 */
export function fieldTextAfterSave(now: string | null, sent: string, stored: boolean): string | null {
  return stored && now === sent ? null : now
}
