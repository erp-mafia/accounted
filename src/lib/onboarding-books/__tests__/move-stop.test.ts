import { describe, expect, it } from 'vitest'
import { booksMoveHref, booksMoveStopOf, readBooksMoveStop, storedBooksMoveStop, unfinishedMove } from '../move-stop'
import type { BooksState } from '../reducer'

type Position = Pick<BooksState, 'step' | 'path' | 'provider' | 'working' | 'imported'>

function at(over: Partial<Position>): Position {
  return { step: 'source', path: null, provider: null, working: false, imported: false, ...over }
}

const COMPANY = '11111111-1111-4111-8111-111111111111'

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

  it('the source list, the bank and the steps after leave the stop as it is', () => {
    expect(booksMoveStopOf(at({ step: 'source' }))).toBeUndefined()
    expect(booksMoveStopOf(at({ step: 'source', path: 'migration' }))).toBeUndefined()
    expect(booksMoveStopOf(at({ step: 'bank', path: 'migration', provider: 'fortnox' }))).toBeUndefined()
    expect(booksMoveStopOf(at({ step: 'resume', path: 'migration' }))).toBeUndefined()
  })

  it('a login step for a provider it does not know says nothing', () => {
    expect(booksMoveStopOf(at({ step: 'provider', path: 'migration', provider: 'unknown' }))).toBeUndefined()
  })
})

describe('readBooksMoveStop', () => {
  it('reads what the act stores', () => {
    expect(readBooksMoveStop({ step: 'provider', provider: 'bjornlunden' })).toEqual({ step: 'provider', provider: 'bjornlunden' })
    expect(readBooksMoveStop({ step: 'sie', provider: 'bokio' })).toEqual({ step: 'sie', provider: 'bokio' })
  })

  it('drops a provider from a SIE step it would not open on (Fortnox logs in instead)', () => {
    expect(readBooksMoveStop({ step: 'sie', provider: 'fortnox' })).toEqual({ step: 'sie', provider: null })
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

  it('the person\'s own stop wins over an older login', () => {
    expect(unfinishedMove({ stop: { step: 'sie', provider: null }, unfinishedConnect: { provider: 'fortnox' }, migrationAvailable: true })?.step).toBe('sie')
  })

  it('nothing to name without a stop', () => {
    expect(unfinishedMove({ stop: null, unfinishedConnect: null, migrationAvailable: true })).toBeNull()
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
