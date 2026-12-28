import { afterEach, describe, expect, it, vi } from 'vitest'
import { availableBooksMoveStop, booksMoveHref, booksMoveStopOf, readBooksMoveStop, storedBooksMoveStop, unfinishedMove } from '../move-stop'
import type { BooksState } from '../reducer'

type Position = Pick<BooksState, 'step' | 'path' | 'provider' | 'working' | 'imported' | 'backToMove'>

function at(over: Partial<Position>): Position {
  return { step: 'source', path: null, provider: null, working: false, imported: false, backToMove: null, ...over }
}

const COMPANY = '11111111-1111-4111-8111-111111111111'

afterEach(() => vi.unstubAllEnvs())

describe('booksMoveStopOf: what each stop in the act keeps', () => {
  it('the login at an old system keeps the provider step and the provider', () => {
    expect(booksMoveStopOf(at({ step: 'provider', path: 'migration', provider: 'fortnox' }))).toEqual({ step: 'provider', provider: 'fortnox' })
  })

  it('the SIE file of a provider whose books come as a file first keeps the provider', () => {
    expect(booksMoveStopOf(at({ step: 'sie', path: 'migration', provider: 'visma' }))).toEqual({ step: 'sie', provider: 'visma' })
  })

  it('a SIE file from any program keeps the SIE step without a provider', () => {
    expect(booksMoveStopOf(at({ step: 'sie', path: 'migration', provider: null }))).toEqual({ step: 'sie', provider: null })
  })

  it('a running import clears the stop: the move waits on nothing the person holds', () => {
    expect(booksMoveStopOf(at({ step: 'sie', path: 'migration', working: true }))).toBeNull()
    expect(booksMoveStopOf(at({ step: 'provider', path: 'migration', provider: 'fortnox', working: true }))).toBeNull()
  })

  it('books in, or a new business, clear the stop on any step', () => {
    expect(booksMoveStopOf(at({ step: 'insight', path: 'migration', imported: true }))).toBeNull()
    expect(booksMoveStopOf(at({ step: 'bank', path: 'fresh' }))).toBeNull()
  })

  it('the source list, a running job and a step reached by a landing leave the stop as it is', () => {
    expect(booksMoveStopOf(at({ step: 'source' }))).toBeUndefined()
    expect(booksMoveStopOf(at({ step: 'source', path: 'migration' }))).toBeUndefined()
    expect(booksMoveStopOf(at({ step: 'resume', path: 'migration' }))).toBeUndefined()
    expect(booksMoveStopOf(at({ step: 'bank', path: null }))).toBeUndefined()
  })

  it('the bank taken first marks the stop it was taken from', () => {
    expect(booksMoveStopOf(at({ step: 'bank', path: 'migration', backToMove: 'sie' }))).toEqual({ step: 'sie', provider: null, bank_first: true })
    expect(booksMoveStopOf(at({ step: 'bank', path: 'migration', provider: 'fortnox', backToMove: 'provider' }))).toEqual({ step: 'provider', provider: 'fortnox', bank_first: true })
  })

  it('back at the move, the marker goes', () => {
    expect(booksMoveStopOf(at({ step: 'sie', path: 'migration' }))).toEqual({ step: 'sie', provider: null })
  })

  it('on past the books the act holds the move done (a provider run that brought only registers goes on too)', () => {
    for (const step of ['bank', 'ai', 'docs', 'skv', 'look', 'done'] as const) {
      expect(booksMoveStopOf(at({ step, path: 'migration', provider: 'fortnox' })), step).toBeNull()
    }
  })

  it('a login step for a provider it does not know says nothing', () => {
    expect(booksMoveStopOf(at({ step: 'provider', path: 'migration', provider: 'unknown' }))).toBeUndefined()
  })
})

describe('readBooksMoveStop', () => {
  it('reads what the act stores', () => {
    expect(readBooksMoveStop({ step: 'provider', provider: 'briox' })).toEqual({ step: 'provider', provider: 'briox' })
    expect(readBooksMoveStop({ step: 'sie', provider: 'bokio' })).toEqual({ step: 'sie', provider: 'bokio' })
  })

  it('drops a provider from a SIE step it would not open on (Fortnox logs in instead)', () => {
    expect(readBooksMoveStop({ step: 'sie', provider: 'fortnox' })).toEqual({ step: 'sie', provider: null })
  })

  it('a provider whose books come as a file first waits on its SIE file', () => {
    expect(readBooksMoveStop({ step: 'provider', provider: 'visma' })).toEqual({ step: 'sie', provider: 'visma' })
  })

  it('keeps the bank-first marker only as true', () => {
    expect(readBooksMoveStop({ step: 'sie', provider: null, bank_first: true })).toEqual({ step: 'sie', provider: null, bank_first: true })
    expect(readBooksMoveStop({ step: 'sie', provider: null, bank_first: 'yes' })).toEqual({ step: 'sie', provider: null })
  })

  it('reads anything else as no stop', () => {
    expect(readBooksMoveStop(null)).toBeNull()
    expect(readBooksMoveStop('sie')).toBeNull()
    expect(readBooksMoveStop({ step: 'bank', provider: null })).toBeNull()
    expect(readBooksMoveStop({ step: 'provider', provider: null })).toBeNull()
  })

  it('reads this person\'s stop for the company from ui_state', () => {
    const uiState = { books_move: { [COMPANY]: { step: 'sie' as const, provider: null } } }
    expect(storedBooksMoveStop(uiState, COMPANY)).toEqual({ step: 'sie', provider: null })
    expect(storedBooksMoveStop(uiState, '22222222-2222-4222-8222-222222222222')).toBeNull()
    expect(storedBooksMoveStop(null, COMPANY)).toBeNull()
  })
})

describe('booksMoveHref: Fortsätt opens the act where the move stopped', () => {
  it('a provider opens its login, or its SIE step when its books come as a file first', () => {
    expect(booksMoveHref({ step: 'provider', provider: 'fortnox' })).toBe('/onboarding/books?provider=fortnox')
    expect(booksMoveHref({ step: 'sie', provider: 'visma' })).toBe('/onboarding/books?provider=visma')
  })

  it('a SIE file from any program opens the SIE step', () => {
    expect(booksMoveHref({ step: 'sie', provider: null })).toBe('/onboarding/books?station=sie')
  })
})

describe('unfinishedMove: what Kom igång names', () => {
  it('names the person\'s own stop', () => {
    expect(unfinishedMove({ stop: { step: 'sie', provider: 'visma' }, unfinishedConnect: null, migrationAvailable: true })).toEqual({
      step: 'sie',
      provider: 'visma',
      href: '/onboarding/books?provider=visma',
    })
  })

  it('without one, a login that was started and never finished is the stop', () => {
    expect(unfinishedMove({ stop: null, unfinishedConnect: { provider: 'fortnox' }, migrationAvailable: true })).toEqual({
      step: 'provider',
      provider: 'fortnox',
      href: '/onboarding/books?provider=fortnox',
    })
  })

  // Everyone who started a login at Björn Lundén that could not succeed.
  it('a started login at a system that takes no new connections is named as its SIE file', () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    const waitsOnFile = { step: 'sie', provider: 'bjornlunden', href: '/onboarding/books?provider=bjornlunden' }
    expect(unfinishedMove({ stop: null, unfinishedConnect: { provider: 'bjornlunden' }, migrationAvailable: true })).toEqual(waitsOnFile)
    const stored = readBooksMoveStop({ step: 'provider', provider: 'bjornlunden' })
    expect(unfinishedMove({ stop: stored, unfinishedConnect: null, migrationAvailable: true })).toEqual(waitsOnFile)
    expect(booksMoveStopOf(at({ step: 'sie', path: 'migration', provider: 'bjornlunden' }))).toEqual({ step: 'sie', provider: 'bjornlunden' })
  })

  it('the person\'s own stop wins over an older login', () => {
    expect(unfinishedMove({ stop: { step: 'sie', provider: null }, unfinishedConnect: { provider: 'fortnox' }, migrationAvailable: true })?.step).toBe('sie')
  })

  it('nothing to name without a stop', () => {
    expect(unfinishedMove({ stop: null, unfinishedConnect: null, migrationAvailable: true })).toBeNull()
  })

  it('a started login at a provider whose books come as a file first is named as its SIE file', () => {
    expect(unfinishedMove({ stop: null, unfinishedConnect: { provider: 'visma' }, migrationAvailable: true })).toEqual({
      step: 'sie',
      provider: 'visma',
      href: '/onboarding/books?provider=visma',
    })
  })

  it('never hands the bank-first marker to Hem', () => {
    expect(unfinishedMove({ stop: { step: 'sie', provider: null, bank_first: true }, unfinishedConnect: null, migrationAvailable: true })).toEqual({
      step: 'sie',
      provider: null,
      href: '/onboarding/books?station=sie',
    })
  })

  it('without the migration extension a login says nothing and a file is any program\'s', () => {
    expect(unfinishedMove({ stop: { step: 'provider', provider: 'fortnox' }, unfinishedConnect: null, migrationAvailable: false })).toBeNull()
    expect(unfinishedMove({ stop: null, unfinishedConnect: { provider: 'fortnox' }, migrationAvailable: false })).toBeNull()
    expect(unfinishedMove({ stop: { step: 'sie', provider: 'visma' }, unfinishedConnect: null, migrationAvailable: false })).toEqual({
      step: 'sie',
      provider: null,
      href: '/onboarding/books?station=sie',
    })
  })
})

describe('availableBooksMoveStop: what the act can open on this deployment', () => {
  it('keeps every stop with the migration extension', () => {
    expect(availableBooksMoveStop({ step: 'provider', provider: 'fortnox' }, true)).toEqual({ step: 'provider', provider: 'fortnox' })
  })

  it('without it, no login stop and no old system on a file', () => {
    expect(availableBooksMoveStop({ step: 'provider', provider: 'fortnox' }, false)).toBeNull()
    expect(availableBooksMoveStop({ step: 'sie', provider: 'visma', bank_first: true }, false)).toEqual({ step: 'sie', provider: null, bank_first: true })
    expect(availableBooksMoveStop(null, false)).toBeNull()
  })
})
