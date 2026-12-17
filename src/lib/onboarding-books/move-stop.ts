/**
 * Where a person left the move of the books from another system: at the
 * login to the old system (the act's provider step) or at its SIE file (the
 * SIE step). The act's own position is browser memory and gone with the tab,
 * so the stop is kept per person and company in user_preferences.ui_state
 * (books_move). Kom igång on Hem names the stop and opens the act on it
 * again; the act opened with nothing else to go on reopens there, and a bank
 * connected first (BANK_FIRST in ./reducer) returns to it after a round trip.
 *
 * The stop never decides that the books are in: the first step of Kom igång
 * is done once an import is in place, and then nothing reads the stop.
 */

import { BOOKS_PATH } from '@/lib/onboarding/books-gate'
import { MIGRATION_PROVIDER_IDS } from '@/lib/providers/catalog'
import type { ProviderName } from '@/lib/providers/types'
import type { UserUiState } from '@/types'
import { SIE_FIRST_PROVIDERS, type BooksState, type BooksStep } from './reducer'

/** The steps of the act a move can wait on. */
export const BOOKS_MOVE_STEPS = ['provider', 'sie'] as const
export type BooksMoveStep = (typeof BOOKS_MOVE_STEPS)[number]

export interface BooksMoveStop {
  step: BooksMoveStep
  /**
   * The old system. Always set on the login step; on the SIE step only for a
   * provider whose books come as a file first (Visma, Bokio), and null for a
   * SIE file from any program.
   */
  provider: ProviderName | null
  /**
   * The person took the bank first from this step (BANK_FIRST in ./reducer)
   * and has not come back to the move yet: after a bank round trip the act
   * returns here. Only this marker sends the bank step back to the move.
   */
  bank_first?: true
}

/** The steps after the books: once the act stands on one, it holds the books part done. */
const AFTER_BOOKS_STEPS: ReadonlySet<BooksStep> = new Set<BooksStep>(['bank', 'ai', 'docs', 'skv', 'look', 'done'])

function moveProvider(value: unknown): ProviderName | null {
  return typeof value === 'string' && (MIGRATION_PROVIDER_IDS as readonly string[]).includes(value)
    ? (value as ProviderName)
    : null
}

/**
 * A stop as stored, or null for anything this build does not read as one.
 * A provider whose books come as a file first (Visma, Bokio) waits on its
 * SIE file, whichever step was stored: the act opens such a provider there.
 */
export function readBooksMoveStop(value: unknown): BooksMoveStop | null {
  if (!value || typeof value !== 'object') return null
  const { step, provider, bank_first } = value as { step?: unknown; provider?: unknown; bank_first?: unknown }
  const named = moveProvider(provider)
  const marker = bank_first === true ? { bank_first: true as const } : {}
  if (step === 'provider' && named && !SIE_FIRST_PROVIDERS.has(named)) return { step, provider: named, ...marker }
  if (step === 'provider' && named) return { step: 'sie', provider: named, ...marker }
  if (step === 'sie') return { step, provider: named && SIE_FIRST_PROVIDERS.has(named) ? named : null, ...marker }
  return null
}

/**
 * The stop as this deployment can open it: a login needs the migration
 * extension, and so does the old system's name on a file. Without it a login
 * stop is no stop and a file stop is a SIE file from any program.
 */
export function availableBooksMoveStop(stop: BooksMoveStop | null, migrationAvailable: boolean): BooksMoveStop | null {
  if (!stop || migrationAvailable) return stop
  if (stop.step === 'provider') return null
  return { ...stop, provider: null }
}

/** This person's stop in the move of the company's books, from their ui_state. */
export function storedBooksMoveStop(uiState: UserUiState | null | undefined, companyId: string): BooksMoveStop | null {
  return readBooksMoveStop(uiState?.books_move?.[companyId])
}

/**
 * What the act's position means for the stored stop:
 * - a stop: the move waits on the person, at the login or the file, marked
 *   bank_first while the bank taken from there is on screen;
 * - null: no move waits (the books came in, an import is running, the act
 *   went on past the books, or the business is new), so the stored stop goes;
 * - undefined: this step says nothing about it and the stored stop stays (the
 *   source list, the genomlysning, a step reached by a landing).
 * The caller passes `imported` true also when the server says the books are
 * here: they win over any stop.
 */
export function booksMoveStopOf(
  state: Pick<BooksState, 'step' | 'path' | 'provider' | 'working' | 'imported' | 'backToMove'>,
): BooksMoveStop | null | undefined {
  if (state.imported || state.path === 'fresh') return null
  if (state.path !== 'migration') return undefined
  if (state.step === 'bank' && state.backToMove) {
    const stop = readBooksMoveStop({ step: state.backToMove, provider: state.provider })
    return stop ? { ...stop, bank_first: true } : undefined
  }
  // On past the books (a registers-only run from a provider ends there too): the act holds the move done.
  if (AFTER_BOOKS_STEPS.has(state.step)) return null
  if (state.step !== 'provider' && state.step !== 'sie') return undefined
  if (state.working) return null
  return readBooksMoveStop({ step: state.step, provider: state.provider }) ?? undefined
}

/**
 * Opens the books act on the stop: ?provider= opens that provider's login,
 * or the SIE step of a provider whose books come as a file first
 * (reducer initialState); ?station=sie the SIE step for any program.
 */
export function booksMoveHref(stop: BooksMoveStop): string {
  return stop.provider ? `${BOOKS_PATH}?provider=${stop.provider}` : `${BOOKS_PATH}?station=sie`
}

export interface UnfinishedMove {
  step: BooksMoveStep
  provider: ProviderName | null
  /** Where Fortsätt goes: the act, on the step the person left. */
  href: string
}

/**
 * The move Kom igång's first step names while it is open, or null for the
 * step as it reads without one. The person's own stop wins. Without one, a
 * login to an old system that was started and never finished
 * (lib/providers/unfinished-connect) is the stop: for a provider whose books
 * come as a file first, its SIE file. What this deployment cannot open is
 * left out (availableBooksMoveStop).
 */
export function unfinishedMove(input: {
  stop: BooksMoveStop | null
  unfinishedConnect: { provider: ProviderName } | null
  migrationAvailable: boolean
}): UnfinishedMove | null {
  const stored = input.stop ?? (input.unfinishedConnect ? readBooksMoveStop({ step: 'provider', provider: input.unfinishedConnect.provider }) : null)
  const stop = availableBooksMoveStop(stored, input.migrationAvailable)
  if (!stop) return null
  return { step: stop.step, provider: stop.provider, href: booksMoveHref(stop) }
}
