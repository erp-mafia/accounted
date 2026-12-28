import { afterEach, describe, expect, it, vi } from 'vitest'
import { booksReducer, hasStepBehind, initialState, stationOf, stepAfterBooks, type BooksEntry, type BooksStep } from '../reducer'

const ALL = { hasMigration: true, hasBanking: true, hasSkatteverket: true }
const NONE = { hasMigration: false, hasBanking: false, hasSkatteverket: false }

function entry(over: Partial<BooksEntry> = {}): BooksEntry {
  return { station: null, provider: null, landedFromProvider: false, selectAccounts: null, skvConnected: false, resumeImportId: null, hasBooks: false, ...over }
}

describe('initialState from the server', () => {
  it('follows a running import job before anything the query string says', () => {
    const s = initialState(entry({ resumeImportId: 'job-1', provider: 'fortnox', landedFromProvider: true, hasBooks: true }))
    expect(s.step).toBe('resume')
    expect(s.path).toBe('migration')
  })

  it('opens on the genomlysning when the books are already here', () => {
    const s = initialState(entry({ hasBooks: true }))
    expect(s.step).toBe('insight')
    expect(s.imported).toBe(true)
  })

  it('a callback landing still wins: the bank and Skatteverket returns are mid-act', () => {
    expect(initialState(entry({ hasBooks: true, station: 'bank' })).step).toBe('bank')
    expect(initialState(entry({ resumeImportId: 'job-1', station: 'skv' })).step).toBe('skv')
  })

  it('a landing knows the books are in: Tillbaka from it opens them, never the question where they were', () => {
    const back = (over: Partial<BooksEntry>, flags = ALL) => booksReducer({ ...initialState(entry(over)), bankPhase: 'pick' }, { type: 'GO_BACK', flags }).step
    expect(back({ hasBooks: true, station: 'bank' })).toBe('insight')
    expect(back({ hasBooks: true, selectAccounts: 'conn-1' })).toBe('insight')
    expect(back({ hasBooks: true, station: 'skv' }, { ...ALL, hasBanking: false })).toBe('insight')
    // No books yet: the question is the step behind.
    expect(back({ station: 'bank' })).toBe('source')
  })

  it('a provider round trip still lands on the provider step, books or not', () => {
    expect(initialState(entry({ hasBooks: true, landedFromProvider: true })).step).toBe('provider')
  })

  it('back from the resume step returns to the source list', () => {
    const s = booksReducer(initialState(entry({ resumeImportId: 'job-1' })), { type: 'GO_BACK', flags: ALL })
    expect(s.step).toBe('source')
  })
})

describe('initialState', () => {
  it('starts at the source question', () => {
    const s = initialState(entry())
    expect(s.step).toBe('source')
    expect(s.bankPhase).toBe('pick')
    expect(s.skvPhase).toBe('open')
  })

  it('mounts the bank step in the authed phase when the callback brought select_accounts', () => {
    const s = initialState(entry({ station: 'bank', selectAccounts: 'conn-1' }))
    expect(s.step).toBe('bank')
    expect(s.bankPhase).toBe('authed')
    expect(s.bankConnectionId).toBe('conn-1')
  })

  it('mounts Skatteverket in the back phase after the callback', () => {
    expect(initialState(entry({ station: 'skv', skvConnected: true })).skvPhase).toBe('back')
    expect(initialState(entry({ station: 'skv' })).skvPhase).toBe('open')
  })

  it('a provider deep link lands on the API step, SIE-first providers on the SIE step', () => {
    expect(initialState(entry({ provider: 'fortnox' })).step).toBe('provider')
    expect(initialState(entry({ provider: 'visma' })).step).toBe('sie')
    expect(initialState(entry({ landedFromProvider: true })).step).toBe('provider')
  })
})

describe('booksReducer', () => {
  it('routes providers by whether their API hands out the ledger', () => {
    const s0 = initialState(entry())
    expect(booksReducer(s0, { type: 'PICK_PROVIDER', provider: 'fortnox' }).step).toBe('provider')
    expect(booksReducer(s0, { type: 'PICK_PROVIDER', provider: 'bokio' }).step).toBe('sie')
    expect(booksReducer(s0, { type: 'PICK_SIE' }).path).toBe('migration')
  })

  describe('a system that takes no new connections (Björn Lundén)', () => {
    afterEach(() => vi.unstubAllEnvs())

    it('goes to its SIE file, picked in the list or linked to', () => {
      vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
      const picked = booksReducer(initialState(entry()), { type: 'PICK_PROVIDER', provider: 'bjornlunden' })
      expect(picked).toMatchObject({ step: 'sie', path: 'migration', provider: 'bjornlunden' })
      expect(initialState(entry({ provider: 'bjornlunden' }))).toMatchObject({ step: 'sie', provider: 'bjornlunden' })
    })

    it('logs in on a self-hosted install', () => {
      vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
      expect(booksReducer(initialState(entry()), { type: 'PICK_PROVIDER', provider: 'bjornlunden' }).step).toBe('provider')
      expect(initialState(entry({ provider: 'bjornlunden' })).step).toBe('provider')
    })
  })

  it('the SIE way out of a provider login lands on the SIE step without the provider', () => {
    // A customer without the provider's paid API add-on picks SIE on the
    // login screen: no registers login may follow the file.
    const atLogin = booksReducer(initialState(entry()), { type: 'PICK_PROVIDER', provider: 'fortnox' })
    expect(atLogin.step).toBe('provider')
    const s = booksReducer(atLogin, { type: 'PICK_SIE' })
    expect(s).toMatchObject({ step: 'sie', path: 'migration', provider: null })
    expect(booksReducer(s, { type: 'GO_BACK', flags: ALL }).step).toBe('source')
  })

  it('a new business skips the books and goes where the flags allow', () => {
    const s0 = initialState(entry())
    expect(booksReducer(s0, { type: 'PICK_FRESH', flags: ALL }).step).toBe('bank')
    expect(booksReducer(s0, { type: 'PICK_FRESH', flags: { ...ALL, hasBanking: false } }).step).toBe('skv')
    expect(booksReducer(s0, { type: 'PICK_FRESH', flags: NONE }).step).toBe('look')
    expect(stepAfterBooks(NONE)).toBe('look')
  })

  describe('a history longer than one run may fetch', () => {
    const yearsLeft = { provider: 'fortnox', count: 4 }
    const afterRun = () => booksReducer(booksReducer(initialState(entry()), { type: 'PICK_PROVIDER', provider: 'fortnox' }), { type: 'IMPORTED', accounts: ['3001'], yearsLeft })

    it('the years still at the old system are known on the last step, also after a reload restores the draft', () => {
      const done = booksReducer(booksReducer(afterRun(), { type: 'AFTER_BOOKS', flags: ALL }), { type: 'TO_DONE' })
      expect(done).toMatchObject({ step: 'done', yearsLeft })
      expect(booksReducer(initialState(entry({ hasBooks: true })), { type: 'RESTORE', state: done })).toMatchObject({ step: 'done', yearsLeft })
    })

    it('a later import has the last word: no years left, or a SIE file that may have brought them', () => {
      expect(booksReducer(afterRun(), { type: 'IMPORTED', yearsLeft: null }).yearsLeft).toBeNull()
      expect(booksReducer(afterRun(), { type: 'IMPORTED', accounts: ['3041'] }).yearsLeft).toBeNull()
    })
  })

  it('IMPORTED collects the account numbers without duplicates', () => {
    let s = initialState(entry())
    s = booksReducer(s, { type: 'IMPORTED', accounts: ['3001', '3041'] })
    s = booksReducer(s, { type: 'IMPORTED', accounts: ['3041', '4010'] })
    expect(s.imported).toBe(true)
    expect(s.importedAccounts).toEqual(['3001', '3041', '4010'])
  })

  it('walks the bank round trip', () => {
    let s = initialState(entry())
    s = booksReducer(s, { type: 'PICK_FRESH', flags: ALL })
    s = booksReducer(s, { type: 'BANK_PICKED', name: 'Swedbank' })
    expect(s.bankPhase).toBe('connecting')
    expect(s.working).toBe(true)
    s = booksReducer(s, { type: 'BANK_AUTHED', name: 'Swedbank', connectionId: 'c1' })
    expect(s.bankPhase).toBe('authed')
    expect(s.working).toBe(false)
    s = booksReducer(s, { type: 'BANK_FETCH' })
    expect(s.bankPhase).toBe('fetching')
    s = booksReducer(s, { type: 'BANK_CONNECTED' })
    expect(s.bankPhase).toBe('connected')
    s = booksReducer(s, { type: 'AFTER_BANK', flags: ALL })
    expect(s.step).toBe('skv')
    expect(stationOf(s.step)).toBe(2)
  })

  it('skipping the bank remembers it on the rail', () => {
    const s = booksReducer(initialState(entry({ station: 'bank' })), { type: 'BANK_SKIP', flags: ALL })
    expect(s.bankSkipped).toBe(true)
    expect(s.step).toBe('skv')
  })

  it('the Skatteverket phases drive the orb', () => {
    let s = initialState(entry({ station: 'skv' }))
    s = booksReducer(s, { type: 'SKV_PHASE', phase: 'leaving' })
    expect(s.working).toBe(true)
    s = booksReducer(s, { type: 'SKV_PHASE', phase: 'away' })
    expect(s.working).toBe(true)
    s = booksReducer(s, { type: 'SKV_PHASE', phase: 'back' })
    expect(s.working).toBe(false)
    s = booksReducer(s, { type: 'SKV_PHASE', phase: 'done' })
    s = booksReducer(s, { type: 'AFTER_SKV' })
    expect(s.step).toBe('look')
    expect(stationOf('look')).toBe(3)
    s = booksReducer(s, { type: 'TO_DONE' })
    expect(s.step).toBe('done')
    expect(stationOf('done')).toBe(4)
  })

  it('Ditt utseende stands between Skatteverket and Klart, whether Skatteverket was connected or skipped', () => {
    const skv = initialState(entry({ station: 'skv' }))
    expect(booksReducer(skv, { type: 'SKV_SKIP' })).toMatchObject({ step: 'look', skvSkipped: true, working: false })
    expect(booksReducer(skv, { type: 'AFTER_SKV' }).step).toBe('look')
    // Without Skatteverket the look follows the bank.
    expect(booksReducer({ ...skv, step: 'bank' }, { type: 'AFTER_BANK', flags: { ...ALL, hasSkatteverket: false } }).step).toBe('look')
    // Back from the look is Skatteverket; back from Klart is the look.
    expect(booksReducer({ ...skv, step: 'look' }, { type: 'GO_BACK', flags: ALL }).step).toBe('skv')
    expect(booksReducer({ ...skv, step: 'done' }, { type: 'GO_BACK', flags: ALL }).step).toBe('look')
  })

  it('GO_BACK walks one step back along the rail', () => {
    let s = initialState(entry({ station: 'bank', selectAccounts: 'c1' }))
    s = booksReducer(s, { type: 'GO_BACK', flags: ALL })
    expect(s.bankPhase).toBe('pick')
    expect(s.bankConnectionId).toBeNull()
    s = booksReducer(s, { type: 'GO_BACK', flags: ALL })
    expect(s.step).toBe('source')
    s = booksReducer(initialState(entry({ station: 'skv' })), { type: 'GO_BACK', flags: ALL })
    expect(s.step).toBe('bank')
    s = booksReducer({ ...initialState(entry()), step: 'look' }, { type: 'GO_BACK', flags: ALL })
    expect(s.step).toBe('skv')
    s = booksReducer({ ...initialState(entry()), step: 'bank', imported: true }, { type: 'GO_BACK', flags: ALL })
    expect(s.step).toBe('insight')
    // A fetched bank re-enters on its verdict: the pour never replays.
    s = booksReducer({ ...initialState(entry()), step: 'skv', bankPhase: 'connected', bankConnectionId: 'c1' }, { type: 'GO_BACK', flags: ALL })
    expect(s.step).toBe('bank')
    expect(s.bankPhase).toBe('pick')
    expect(s.bankConnectionId).toBe('c1')
    const src = initialState(entry())
    expect(booksReducer(src, { type: 'GO_BACK', flags: ALL })).toBe(src)
  })

  it('SET_WORKING returns the same state when nothing changes', () => {
    const s = initialState(entry())
    expect(booksReducer(s, { type: 'SET_WORKING', working: false })).toBe(s)
    expect(booksReducer(s, { type: 'SET_WORKING', working: true }).working).toBe(true)
  })

  it('restores navigation without forgetting committed books or replaying bank sync', () => {
    const imported = { ...initialState(entry()), imported: true, importedAccounts: ['1930'] }
    const saved = { ...initialState(entry()), step: 'bank' as const, bankPhase: 'fetching' as const, working: true }
    const restored = booksReducer(imported, { type: 'RESTORE', state: saved })
    expect(restored).toMatchObject({ step: 'bank', imported: true, importedAccounts: ['1930'], bankPhase: 'pick', working: false })
  })

  it('keeps bank account selections on restore and clears them for a different connection', () => {
    const saved = { ...initialState(entry()), bankConnectionId: 'connection-1', bankPhase: 'authed' as const, bankDraft: { ticked: { account: true }, picks: { account: '1930' }, mode: 'date' as const, customDate: '2026-01-01' } }
    const restored = booksReducer(initialState(entry()), { type: 'RESTORE', state: saved })
    expect(restored.bankDraft).toEqual(saved.bankDraft)
    expect(booksReducer(restored, { type: 'BANK_AUTHED', connectionId: 'connection-2', name: 'Acme Bank' }).bankDraft).toBeUndefined()
  })

  it('skips unavailable stations when going back from a redirect entry', () => {
    const flags = { hasMigration: true, hasBanking: false, hasSkatteverket: false }
    expect(booksReducer({ ...initialState(entry()), step: 'look' }, { type: 'GO_BACK', flags }).step).toBe('source')
    expect(booksReducer({ ...initialState(entry()), step: 'skv', imported: true }, { type: 'GO_BACK', flags }).step).toBe('insight')
  })
})

describe('Tillbaka never acts as a skip', () => {
  const STEPS: BooksStep[] = ['source', 'sie', 'provider', 'resume', 'insight', 'bank', 'skv', 'look', 'done']
  const BANK_PHASES = ['pick', 'connecting', 'authed', 'fetching', 'connected'] as const
  const FLAG_SETS = [ALL, NONE, { ...ALL, hasBanking: false }, { ...ALL, hasSkatteverket: false }]

  it('offers no Tillbaka on the first step, and one on every step after it', () => {
    // Nothing lies behind the source question: the company journey before it
    // ended by creating the company. Tillbaka there opened the skip confirm.
    expect(hasStepBehind('source')).toBe(false)
    for (const step of STEPS.filter((s) => s !== 'source')) expect(hasStepBehind(step), step).toBe(true)
  })

  it('goes back from every step without recording a skip or moving forward along the rail', () => {
    for (const step of STEPS) {
      for (const bankPhase of BANK_PHASES) {
        for (const imported of [false, true]) {
          for (const flags of FLAG_SETS) {
            const from = { ...initialState(entry()), step, bankPhase, imported }
            const to = booksReducer(from, { type: 'GO_BACK', flags })
            const label = `${step}, bank ${bankPhase}, imported ${imported}`
            expect(to.bankSkipped, label).toBe(false)
            expect(to.skvSkipped, label).toBe(false)
            expect(stationOf(to.step), label).toBeLessThanOrEqual(stationOf(from.step))
            // A step with one behind it always moves; the first changes nothing.
            if (hasStepBehind(step)) expect(to.step !== from.step || to.bankPhase !== from.bankPhase, label).toBe(true)
            else expect(to, label).toBe(from)
          }
        }
      }
    }
  })

  it('takes back the skip of the step it leaves', () => {
    const skippedBoth = { ...initialState(entry()), step: 'skv' as const, bankSkipped: true, skvSkipped: true }
    const atBank = booksReducer(skippedBoth, { type: 'GO_BACK', flags: ALL })
    expect(atBank).toMatchObject({ step: 'bank', skvSkipped: false })
    expect(booksReducer(atBank, { type: 'GO_BACK', flags: ALL })).toMatchObject({ step: 'source', bankSkipped: false })
  })

  it('reopens a skipped step unskipped when Tillbaka returns to it through the browser entries', () => {
    const atBank = booksReducer(initialState(entry()), { type: 'PICK_FRESH', flags: ALL })
    const skipped = booksReducer(atBank, { type: 'BANK_SKIP', flags: ALL })
    expect(skipped).toMatchObject({ step: 'skv', bankSkipped: true })
    expect(booksReducer(skipped, { type: 'RESTORE', state: atBank })).toMatchObject({ step: 'bank', bankSkipped: false })
  })
})

describe('a move that waits (pendingMove, Kom igång\'s Fortsätt)', () => {
  it('the act opened with no landing reopens a waiting move where it stopped, not at the source list', () => {
    expect(initialState(entry({ pendingMove: { step: 'provider', provider: 'fortnox' } }))).toMatchObject({ step: 'provider', path: 'migration', provider: 'fortnox' })
    expect(initialState(entry({ pendingMove: { step: 'sie', provider: null } }))).toMatchObject({ step: 'sie', path: 'migration' })
    expect(initialState(entry({ hasBooks: true, pendingMove: { step: 'sie', provider: null } })).step).toBe('insight')
    expect(initialState(entry({ provider: 'visma', pendingMove: { step: 'provider', provider: 'fortnox' } }))).toMatchObject({ step: 'sie', provider: 'visma' })
  })

  it('Fortsätt for a SIE file from any program opens the SIE step', () => {
    expect(initialState(entry({ station: 'sie' }))).toMatchObject({ step: 'sie', path: 'migration', provider: null })
    expect(initialState(entry({ station: 'sie', resumeImportId: 'job-1' })).step).toBe('resume')
  })

  it('books in win over the SIE link: a reload after the import never opens the upload again', () => {
    const s = initialState(entry({ station: 'sie', hasBooks: true }))
    expect(s.step).not.toBe('sie')
    expect(s).toMatchObject({ step: 'insight', imported: true })
  })
})

describe('the bank first while the move waits (BANK_FIRST)', () => {
  const SRC = { ...ALL, sourcesFlow: true }
  const atSie = booksReducer(initialState(entry()), { type: 'PICK_SIE' })
  const atLogin = booksReducer(initialState(entry()), { type: 'PICK_PROVIDER', provider: 'fortnox' })

  it('opens the bank from the SIE file and from the login, remembering which', () => {
    expect(booksReducer(atSie, { type: 'BANK_FIRST', flags: ALL })).toMatchObject({ step: 'bank', backToMove: 'sie', path: 'migration', imported: false })
    expect(booksReducer(atLogin, { type: 'BANK_FIRST', flags: ALL })).toMatchObject({ step: 'bank', backToMove: 'provider', provider: 'fortnox' })
  })

  it('comes back to the move whichever way the bank is left', () => {
    for (const flags of [ALL, SRC]) {
      const atBank = booksReducer(atSie, { type: 'BANK_FIRST', flags })
      expect(booksReducer(atBank, { type: 'AFTER_BANK', flags })).toMatchObject({ step: 'sie', backToMove: null })
      expect(booksReducer(atBank, { type: 'BANK_SKIP', flags })).toMatchObject({ step: 'sie', backToMove: null, bankSkipped: true })
      expect(booksReducer(atBank, { type: 'GO_BACK', flags })).toMatchObject({ step: 'sie', backToMove: null })
    }
    const atBank = booksReducer(atLogin, { type: 'BANK_FIRST', flags: ALL })
    expect(booksReducer(atBank, { type: 'AFTER_BANK', flags: ALL })).toMatchObject({ step: 'provider', provider: 'fortnox' })
  })

  it('once back at the move, the bank goes on to the steps after it again', () => {
    const back = booksReducer(booksReducer(atSie, { type: 'BANK_FIRST', flags: ALL }), { type: 'AFTER_BANK', flags: ALL })
    const imported = booksReducer(booksReducer(back, { type: 'IMPORTED' }), { type: 'TO_INSIGHT' })
    const atBank = booksReducer(imported, { type: 'AFTER_BOOKS', flags: ALL })
    expect(atBank.step).toBe('bank')
    expect(booksReducer(atBank, { type: 'AFTER_BANK', flags: ALL }).step).toBe('skv')
  })

  it('only from the move steps, never while an import runs, never without a bank step', () => {
    const source = initialState(entry())
    expect(booksReducer(source, { type: 'BANK_FIRST', flags: ALL })).toBe(source)
    const running = booksReducer(atSie, { type: 'SET_WORKING', working: true })
    expect(booksReducer(running, { type: 'BANK_FIRST', flags: ALL })).toBe(running)
    expect(booksReducer(atSie, { type: 'BANK_FIRST', flags: NONE })).toBe(atSie)
  })

  it('a bank round trip reloads the act and still comes back to the stop the bank was taken from', () => {
    const pendingMove = { step: 'sie' as const, provider: null, bank_first: true as const }
    const landed = initialState(entry({ station: 'bank', selectAccounts: 'conn-1', pendingMove }))
    expect(landed).toMatchObject({ step: 'bank', bankPhase: 'authed', path: 'migration', backToMove: 'sie' })
    expect(booksReducer(landed, { type: 'AFTER_BANK', flags: ALL }).step).toBe('sie')
    expect(initialState(entry({ station: 'bank', pendingMove: { step: 'provider', provider: 'fortnox', bank_first: true } }))).toMatchObject({ step: 'bank', backToMove: 'provider', provider: 'fortnox' })
  })

  it('a stored stop without the bank-first marker sends the bank on, as before', () => {
    // A provider run that brought only registers went on to the bank with its stop still stored.
    const landed = initialState(entry({ station: 'bank', selectAccounts: 'conn-1', pendingMove: { step: 'provider', provider: 'fortnox' } }))
    expect(landed.backToMove ?? null).toBeNull()
    expect(landed.path).toBeNull()
    expect(booksReducer(landed, { type: 'AFTER_BANK', flags: ALL }).step).toBe('skv')
  })

  it('a stored stop means nothing once the books are in', () => {
    const landed = initialState(entry({ station: 'bank', hasBooks: true, pendingMove: { step: 'sie', provider: null, bank_first: true } }))
    expect(landed.backToMove ?? null).toBeNull()
    expect(booksReducer(landed, { type: 'AFTER_BANK', flags: ALL }).step).toBe('skv')
  })
})

describe('a business stored as new (freshStart)', () => {
  it('keeps the answer through a bank or Skatteverket that reloads the act', () => {
    expect(initialState(entry({ station: 'bank', freshStart: 'bank' }))).toMatchObject({ step: 'bank', path: 'fresh' })
    expect(initialState(entry({ station: 'bank', selectAccounts: 'conn-1', freshStart: 'bank' }))).toMatchObject({ step: 'bank', bankPhase: 'authed', path: 'fresh' })
    expect(initialState(entry({ station: 'skv', skvConnected: true, freshStart: 'bank' }))).toMatchObject({ step: 'skv', skvPhase: 'back', path: 'fresh' })
  })

  it('opened again it goes on after the books, and Tillbaka still reaches the question', () => {
    const s = initialState(entry({ freshStart: 'bank' }))
    expect(s).toMatchObject({ step: 'bank', path: 'fresh' })
    expect(booksReducer(s, { type: 'GO_BACK', flags: ALL }).step).toBe('source')
  })

  it('without a bank step it goes on at the first step the deployment has', () => {
    const next = stepAfterBooks(NONE)
    expect(initialState(entry({ freshStart: next })).step).toBe(next)
  })

  it('verifikat booked here do not turn a new business into a moved one', () => {
    expect(initialState(entry({ hasBooks: true, freshStart: 'bank' }))).toMatchObject({ step: 'insight', path: 'fresh' })
    expect(initialState(entry({ hasBooks: true }))).toMatchObject({ step: 'insight', path: 'migration' })
  })

  it('a move picked since, a link to one or a running import wins', () => {
    expect(initialState(entry({ freshStart: 'bank', pendingMove: { step: 'sie', provider: 'visma' } }))).toMatchObject({ step: 'sie', path: 'migration' })
    expect(initialState(entry({ freshStart: 'bank', provider: 'fortnox' }))).toMatchObject({ step: 'provider', path: 'migration' })
    expect(initialState(entry({ freshStart: 'bank', station: 'sie' }))).toMatchObject({ step: 'sie', path: 'migration' })
    expect(initialState(entry({ freshStart: 'bank', resumeImportId: 'job-1' }))).toMatchObject({ step: 'resume', path: 'migration' })
  })

  it('a company that has not answered is asked', () => {
    expect(initialState(entry({ freshStart: null }))).toMatchObject({ step: 'source', path: null })
  })
})
