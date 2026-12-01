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
import { SIE_FIRST_PROVIDERS, type BooksState } from './reducer'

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
}

function moveProvider(value: unknown): ProviderName | null {
  return typeof value === 'string' && (MIGRATION_PROVIDER_IDS as readonly string[]).includes(value)
    ? (value as ProviderName)
    : null
}

/** A stop as stored, or null for anything this build does not read as one. */
export function readBooksMoveStop(value: unknown): BooksMoveStop | null {
  if (!value || typeof value !== 'object') return null
  const { step, provider } = value as { step?: unknown; provider?: unknown }
  const named = moveProvider(provider)
  if (step === 'provider') return named ? { step, provider: named } : null
  if (step === 'sie') return { step, provider: named && SIE_FIRST_PROVIDERS.has(named) ? named : null }
  return null
}

/** This person's stop in the move of the company's books, from their ui_state. */
export function storedBooksMoveStop(uiState: UserUiState | null | undefined, companyId: string): BooksMoveStop | null {
  return readBooksMoveStop(uiState?.books_move?.[companyId])
}

/**
 * What the act's position means for the stored stop:
 * - a stop: the move waits on the person, at the login or the file;
 * - null: no move waits (the books came in, an import is running, or the
 *   business is new), so the stored stop goes;
 * - undefined: this step says nothing about it and the stored stop stays (the
 *   source list, the bank and the steps after the books).
 */
export function booksMoveStopOf(
  state: Pick<BooksState, 'step' | 'path' | 'provider' | 'working' | 'imported'>,
): BooksMoveStop | null | undefined {
  if (state.imported || state.path === 'fresh') return null
  if (state.path !== 'migration' || (state.step !== 'provider' && state.step !== 'sie')) return undefined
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

export interface UnfinishedMove extends BooksMoveStop {
  /** Where Fortsätt goes: the act, on the step the person left. */
  href: string
}

/**
 * The move Kom igång's first step names while it is open, or null for the
 * step as it reads without one. The person's own stop wins. Without one, a
 * login to an old system that was started and never finished
 * (lib/providers/unfinished-connect) is the stop. A login needs the migration
 * extension, and so does the old system's name on a file: without it a
 * login stop says nothing and a file stop is a SIE file from any program.
 */
export function unfinishedMove(input: {
  stop: BooksMoveStop | null
  unfinishedConnect: { provider: ProviderName } | null
  migrationAvailable: boolean
}): UnfinishedMove | null {
  let stop = input.stop ?? (input.unfinishedConnect ? readBooksMoveStop({ step: 'provider', provider: input.unfinishedConnect.provider }) : null)
  if (!stop) return null
  if (!input.migrationAvailable) {
    if (stop.step === 'provider') return null
    stop = { step: 'sie', provider: null }
  }
  return { ...stop, href: booksMoveHref(stop) }
}
