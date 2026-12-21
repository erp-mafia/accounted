import type { SyncTextFn } from './sync-text'

/**
 * What a sync that brought in nothing tells the person (PH 221).
 *
 * "0 nya transaktioner" next to a freshly read balance looked like a
 * connection that only reads the balance. The bank's answer was one of three
 * different things, and each gets its own sentence:
 * - 'other_currency': it sent booked entries, all in another currency than
 *   the account's, which cannot be booked on it (crm#1767: a wallet with no
 *   fixed currency). They come in as a bank file on an account in their
 *   currency. Named first: it is the one the person has to act on.
 * - 'not_booked': it sent entries, none of them booked yet (pending card
 *   purchases and the like). They are imported once the bank books them.
 * - 'nothing': it sent no entries for the window. Transactions the person
 *   sees in the bank but not here come in as a bank file.
 * Null whenever something came in, was already here (duplicates) or failed
 * (errors): the ordinary count, or the error, already says what happened.
 */
export interface SyncCounts {
  imported: number
  duplicates: number
  errors?: number
  notBooked?: number
  otherCurrency?: number
}

export type EmptySyncKind = 'other_currency' | 'not_booked' | 'nothing'

export function emptySyncKind(counts: SyncCounts): EmptySyncKind | null {
  if (counts.imported > 0 || counts.duplicates > 0 || (counts.errors ?? 0) > 0) return null
  if ((counts.otherCurrency ?? 0) > 0) return 'other_currency'
  return (counts.notBooked ?? 0) > 0 ? 'not_booked' : 'nothing'
}

export function describeEmptySync(counts: SyncCounts, t: SyncTextFn): string | null {
  const kind = emptySyncKind(counts)
  if (kind === 'other_currency') return describeOtherCurrency(counts.otherCurrency, t)
  if (kind === 'not_booked') return t('empty_not_booked', { count: counts.notBooked ?? 0 })
  if (kind === 'nothing') return t('empty_nothing')
  return null
}

/**
 * The other-currency sentence on its own, for a sync that imported rows as
 * well: those rows are counted as usual, and this says what was left out.
 * Null when nothing was set aside.
 */
export function describeOtherCurrency(otherCurrency: number | undefined, t: SyncTextFn): string | null {
  const n = otherCurrency ?? 0
  if (n <= 0) return null
  return t('other_currency', { count: n })
}
