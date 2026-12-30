/**
 * Act two of the onboarding journey (issue #2438): the step machine for
 * Böckerna, Banken, Skatteverket, Ditt utseende, Klart (with `sourcesFlow`,
 * the AI and the receipts get a station each between the bank and
 * Skatteverket). Ditt utseende is the app's colours and light or dark, on
 * every deployment and in both arrangements. Pure and tested; the component
 * only dispatches. Sub-phases inside a step (the bank round trip, the
 * Skatteverket handshake) live here too so a redirect return can mount
 * straight into the right phase from the URL.
 */

import { takesNewConnections } from '@/lib/providers/catalog'
import { addImportRemarks, type ImportRemark } from './import-remarks'

export type BooksStep = 'source' | 'sie' | 'provider' | 'resume' | 'insight' | 'bank' | 'ai' | 'docs' | 'skv' | 'look' | 'done'
export type BooksStation = 0 | 1 | 2 | 3 | 4 | 5 | 6
export type SourcePath = 'migration' | 'fresh' | null
export type BankPhase = 'pick' | 'connecting' | 'authed' | 'fetching' | 'connected'
export type SkvPhase = 'open' | 'leaving' | 'away' | 'back' | 'done'

/** Providers whose API does not hand out the ledger: SIE first, registers after. */
export const SIE_FIRST_PROVIDERS = new Set(['visma', 'bokio'])

/** Whether the move from `provider` starts with a SIE file: SIE first, or a system that takes no new connections. */
export function startsWithSieFile(provider: string): boolean {
  return SIE_FIRST_PROVIDERS.has(provider) || !takesNewConnections(provider)
}

export interface BooksFlags {
  hasMigration: boolean
  hasBanking: boolean
  hasSkatteverket: boolean
  /** Accounted can be appointed as ombud (system auth on): the step appoints instead of a BankID login. */
  skvOmbud?: boolean
  /** The arrangement with the AI and the receipts as steps of their own (after the bank, before Skatteverket). */
  sourcesFlow?: boolean
  /**
   * The receipts step has a mailbox to offer: the deployment receives from
   * Kivra or Billo and the company has a legal person's number (neither
   * serves any other). Without it the step is passed over.
   */
  hasDocs?: boolean
}

export interface BooksState {
  step: BooksStep
  path: SourcePath
  provider: string | null
  /** The books arrived in this session (or were already here). */
  imported: boolean
  /** Account numbers the import brought in: the momskod check reads these. */
  importedAccounts: string[]
  /** What the imports of this act found that needs a look (import-remarks.ts). Absent in a draft from before it was kept. */
  importRemarks?: ImportRemark[]
  /**
   * The old system has more fiscal years than one run may fetch, and this
   * many are still there after the latest one (fiscalYearsLeft): the last
   * step links to the next run.
   */
  yearsLeft?: { provider: string; count: number } | null
  /** Something is running: the orb works. */
  working: boolean
  bankPhase: BankPhase
  bankName: string | null
  bankConnectionId: string | null
  bankSkipped: boolean
  skvPhase: SkvPhase
  skvSkipped: boolean
  /**
   * The bank came first while the move waits on its login or its SIE file
   * (BANK_FIRST): the step the bank step returns to, whichever way it is
   * left. Null or absent: the bank step goes on to the steps after it.
   */
  backToMove?: 'provider' | 'sie' | null
  bankDraft?: {
    ticked: Record<string, boolean>
    picks: Record<string, string>
    mode: 'auto' | '90' | 'fy' | 'date'
    customDate: string
  }
}

export type BooksAction =
  | { type: 'RESTORE'; state: BooksState }
  | { type: 'BANK_DRAFT'; draft: NonNullable<BooksState['bankDraft']> }
  | { type: 'PICK_PROVIDER'; provider: string }
  | { type: 'PICK_SIE' }
  | { type: 'PICK_FRESH'; flags: BooksFlags }
  | { type: 'BACK_TO_SOURCE' }
  | { type: 'IMPORTED'; accounts?: string[]; yearsLeft?: BooksState['yearsLeft'] }
  /** One year or file is in: what its import found. */
  | { type: 'IMPORT_REMARKS'; remarks: ImportRemark[] }
  | { type: 'SET_WORKING'; working: boolean }
  | { type: 'TO_INSIGHT' }
  | { type: 'AFTER_BOOKS'; flags: BooksFlags }
  | { type: 'BANK_PICKED'; name: string }
  | { type: 'BANK_PICK_FAILED' }
  | { type: 'BANK_AUTHED'; name: string; connectionId: string }
  | { type: 'BANK_FETCH' }
  | { type: 'BANK_CONNECTED' }
  | { type: 'BANK_SKIP'; flags: BooksFlags }
  | { type: 'BANK_FIRST'; flags: BooksFlags }
  | { type: 'AFTER_BANK'; flags: BooksFlags }
  | { type: 'AFTER_AI'; flags: BooksFlags }
  | { type: 'AFTER_DOCS'; flags: BooksFlags }
  | { type: 'SKV_PHASE'; phase: SkvPhase }
  | { type: 'SKV_SKIP' }
  /** Skatteverket is connected: on to the look. */
  | { type: 'AFTER_SKV' }
  | { type: 'TO_DONE' }
  | { type: 'GO_BACK'; flags: BooksFlags }

const STATION_OF: Record<BooksStep, BooksStation> = {
  source: 0,
  sie: 0,
  provider: 0,
  resume: 0,
  insight: 0,
  bank: 1,
  ai: 1,
  docs: 1,
  skv: 2,
  look: 3,
  done: 4,
}

const SOURCES_STATION_OF: Record<BooksStep, BooksStation> = {
  source: 0,
  sie: 0,
  provider: 0,
  resume: 0,
  insight: 0,
  bank: 1,
  ai: 2,
  docs: 3,
  skv: 4,
  look: 5,
  done: 6,
}

/** How many stations the rail lists: always all of them, whether or not the deployment has the step. */
export function stationCount(flags?: BooksFlags): number {
  return flags?.sourcesFlow ? 7 : 5
}

export function stationOf(step: BooksStep, flags?: BooksFlags): BooksStation {
  return (flags?.sourcesFlow ? SOURCES_STATION_OF : STATION_OF)[step]
}

/** The steps after the books, in order: the one list "next" and "one step back" both read. */
export function stepsAfterBooks(flags: BooksFlags): BooksStep[] {
  const steps: BooksStep[] = []
  if (flags.hasBanking) steps.push('bank')
  if (flags.sourcesFlow) steps.push('ai')
  if (flags.sourcesFlow && flags.hasDocs) steps.push('docs')
  if (flags.hasSkatteverket) steps.push('skv')
  steps.push('look')
  steps.push('done')
  return steps
}

function stepAfter(step: BooksStep, flags: BooksFlags): BooksStep {
  const steps = stepsAfterBooks(flags)
  const at = steps.indexOf(step)
  if (at >= 0) return steps[Math.min(at + 1, steps.length - 1)]
  // The receipts step a company is not offered (a restored draft): onward to what follows it, never back to the bank.
  if (step === 'docs') return flags.hasSkatteverket ? 'skv' : 'look'
  // Any other step this deployment does not list (a restored draft): the first step after the books.
  return steps[0]
}

/** One step back from a step after the books; before the first one, the books themselves. */
function stepBefore(step: BooksStep, flags: BooksFlags, imported: boolean): BooksStep {
  const steps = stepsAfterBooks(flags)
  const at = steps.indexOf(step)
  if (at > 0) return steps[at - 1]
  return imported ? 'insight' : 'source'
}

/** The step after the books: the bank if it exists, else the next one on the list. */
export function stepAfterBooks(flags: BooksFlags): BooksStep {
  return stepsAfterBooks(flags)[0]
}

export function stepAfterBank(flags: BooksFlags): BooksStep {
  return stepAfter('bank', flags)
}

/**
 * Whether Tillbaka has a step to return to. The source question is the act's
 * first, and what came before it (the company journey) ended by creating the
 * company, so nothing lies behind it and it shows no Tillbaka. Leaving the
 * act is "Hoppa över tills vidare", a choice of its own: Tillbaka opened that
 * confirm from the first step, which read as the app taking back for skip.
 */
export function hasStepBehind(step: BooksStep): boolean {
  return step !== 'source'
}

export interface BooksEntry {
  /** ?station= from the gate rewrite or the Skatteverket return. */
  station: string | null
  /** ?provider= deep link. */
  provider: string | null
  /** The provider OAuth round trip landed here (?migration= / ?consentId= / ?handoff=). */
  landedFromProvider: boolean
  /** ?select_accounts= from the bank callback: the bank is authed, accounts wait. */
  selectAccounts: string | null
  /** ?skv_connected=true from the Skatteverket callback. */
  skvConnected: boolean
  /** An import job still running or paused on the server (lib/onboarding-books/resume). */
  resumeImportId: string | null
  /** Posted entries already exist: the books are here, whatever the browser remembers. */
  hasBooks: boolean
  /**
   * Where this person's move waits, as the server keeps it
   * (lib/onboarding-books/move-stop): the act opened with nothing else to
   * go on reopens there, and when the bank was taken first from it
   * (bank_first), the bank step returns to it after a round trip.
   */
  pendingMove?: { step: 'provider' | 'sie'; provider: string | null; bank_first?: true } | null
  /**
   * The company is stored as a new business (initial_setup_path 'fresh'): the
   * step after the books. The act opened with nothing else to go on starts
   * there, and a landing mid-act keeps the answer. Null or absent: not said.
   */
  freshStart?: BooksStep | null
}

export function initialState(entry: BooksEntry): BooksState {
  const base: BooksState = {
    step: 'source',
    path: entry.freshStart ? 'fresh' : null,
    provider: entry.provider,
    imported: entry.hasBooks,
    importedAccounts: [],
    working: false,
    bankPhase: 'pick',
    bankName: null,
    bankConnectionId: null,
    bankSkipped: false,
    skvPhase: 'open',
    skvSkipped: false,
  }
  // The bank came first while the move waits (BANK_FIRST, stored as
  // bank_first) and its round trip reloaded the act: the bank step returns to
  // the move after it. A stop without the marker sends nothing back.
  const moveWaits: Pick<BooksState, 'path' | 'provider' | 'backToMove'> | null = entry.pendingMove?.bank_first && !entry.hasBooks
    ? { path: 'migration', provider: entry.provider ?? entry.pendingMove.provider, backToMove: entry.pendingMove.step }
    : null
  if (entry.selectAccounts) {
    return { ...base, ...moveWaits, step: 'bank', bankPhase: 'authed', bankConnectionId: entry.selectAccounts }
  }
  if (entry.station === 'bank') return { ...base, ...moveWaits, step: 'bank' }
  if (entry.station === 'skv') {
    return { ...base, step: 'skv', skvPhase: entry.skvConnected ? 'back' : 'open' }
  }
  // The server's word beats the query string from here: a running import
  // is followed, existing books open on the genomlysning (product direction
  // 2026-09-14: a reload must never restart at "Var fanns bokföringen?").
  if (entry.resumeImportId) return { ...base, step: 'resume', path: 'migration' }
  if (entry.landedFromProvider || (entry.provider && !startsWithSieFile(entry.provider))) {
    return { ...base, step: 'provider', path: 'migration' }
  }
  if (entry.provider) return { ...base, step: 'sie', path: 'migration' }
  // Books in win over Kom igång's link and over a stored stop: no second import is invited.
  if (entry.hasBooks) return { ...base, step: 'insight', path: base.path ?? 'migration' }
  // Kom igång's Fortsätt for a move that waits on a SIE file from any program.
  if (entry.station === 'sie') return { ...base, step: 'sie', path: 'migration' }
  // A move that waits on its login or its file reopens there, as a reload does.
  if (entry.pendingMove) return { ...base, step: entry.pendingMove.step, path: 'migration', provider: entry.pendingMove.provider }
  // "Det här är ny verksamhet" is answered once; Tillbaka still reaches the question.
  if (entry.freshStart) return { ...base, step: entry.freshStart }
  return base
}

export function booksReducer(state: BooksState, action: BooksAction): BooksState {
  switch (action.type) {
    case 'RESTORE': {
      const restored = action.state
      return {
        ...restored,
        imported: state.imported || restored.imported,
        importedAccounts: Array.from(new Set([...state.importedAccounts, ...restored.importedAccounts])),
        importRemarks: addImportRemarks(state.importRemarks, restored.importRemarks ?? []),
        working: false,
        // Completed work is read from findings; never replay a fetch animation.
        bankPhase: restored.bankPhase === 'authed' ? 'authed' : 'pick',
        skvPhase: 'open',
      }
    }
    case 'BANK_DRAFT':
      return { ...state, bankDraft: action.draft }
    case 'PICK_PROVIDER':
      return {
        ...state,
        provider: action.provider,
        path: 'migration',
        step: startsWithSieFile(action.provider) ? 'sie' : 'provider',
      }
    case 'PICK_SIE':
      return { ...state, provider: null, path: 'migration', step: 'sie' }
    case 'PICK_FRESH':
      return { ...state, path: 'fresh', step: stepAfterBooks(action.flags) }
    case 'BACK_TO_SOURCE':
      return { ...state, step: 'source', provider: null, working: false }
    case 'IMPORTED':
      return {
        ...state,
        imported: true,
        path: state.path ?? 'migration',
        importedAccounts: action.accounts
          ? Array.from(new Set([...state.importedAccounts, ...action.accounts]))
          : state.importedAccounts,
        // The latest import's word: one that names none (a SIE file) may have brought them.
        yearsLeft: action.yearsLeft ?? null,
      }
    case 'IMPORT_REMARKS':
      return action.remarks.length === 0 ? state : { ...state, importRemarks: addImportRemarks(state.importRemarks, action.remarks) }
    case 'SET_WORKING':
      return state.working === action.working ? state : { ...state, working: action.working }
    case 'TO_INSIGHT':
      return { ...state, step: 'insight', working: false }
    case 'AFTER_BOOKS':
      return { ...state, step: stepAfterBooks(action.flags) }
    case 'BANK_PICKED':
      return { ...state, bankPhase: 'connecting', bankName: action.name, working: true }
    case 'BANK_PICK_FAILED':
      return { ...state, bankPhase: 'pick', working: false }
    case 'BANK_AUTHED':
      return {
        ...state,
        step: 'bank',
        bankPhase: 'authed',
        bankName: action.name,
        bankConnectionId: action.connectionId,
        bankDraft: action.connectionId === state.bankConnectionId ? state.bankDraft : undefined,
        working: false,
      }
    case 'BANK_FETCH':
      return { ...state, bankPhase: 'fetching', working: true }
    case 'BANK_CONNECTED':
      return { ...state, bankPhase: 'connected', working: false }
    case 'BANK_FIRST': {
      // From the move's own steps, while nothing runs there, and only where
      // the act has a bank step: the bank first, then back to the move.
      const from = state.step
      if (from !== 'provider' && from !== 'sie') return state
      if (state.working || !action.flags.hasBanking) return state
      return { ...state, step: 'bank', backToMove: from }
    }
    case 'BANK_SKIP':
      if (state.backToMove) return { ...state, bankSkipped: true, step: state.backToMove, backToMove: null, working: false }
      return { ...state, bankSkipped: true, step: stepAfterBank(action.flags), working: false }
    case 'AFTER_BANK':
      if (state.backToMove) return { ...state, step: state.backToMove, backToMove: null }
      return { ...state, step: stepAfterBank(action.flags) }
    case 'AFTER_AI':
      return { ...state, step: stepAfter('ai', action.flags), working: false }
    case 'AFTER_DOCS':
      return { ...state, step: stepAfter('docs', action.flags), working: false }
    case 'SKV_PHASE':
      return {
        ...state,
        skvPhase: action.phase,
        working: action.phase === 'leaving' || action.phase === 'away',
      }
    case 'SKV_SKIP':
      return { ...state, skvSkipped: true, step: 'look', working: false }
    case 'AFTER_SKV':
      return { ...state, step: 'look', working: false }
    case 'TO_DONE':
      return { ...state, step: 'done', working: false }
    case 'GO_BACK': {
      // One step back along the rail. Inside the bank step, back from the
      // accounts returns to the bank list; the pending connection row stays.
      switch (state.step) {
        case 'sie':
        case 'provider':
        case 'resume':
        case 'insight':
          return { ...state, step: 'source', provider: null, working: false }
        case 'bank':
          if (state.bankPhase === 'authed') return { ...state, bankPhase: 'pick', bankConnectionId: null, working: false }
          // Past the fetch the connection is real: the step re-enters on its verdict, never on the pour.
          // A bank taken first goes back to the move it came from.
          return { ...state, step: state.backToMove ?? (state.imported ? 'insight' : 'source'), backToMove: null, bankPhase: 'pick', bankConnectionId: null, bankSkipped: false, working: false }
        case 'ai':
        case 'docs':
        case 'skv':
          return { ...state, step: stepBefore(state.step, action.flags, state.imported), bankPhase: 'pick', skvSkipped: false, skvPhase: 'open', working: false }
        case 'look':
        case 'done':
          return { ...state, step: stepBefore(state.step, action.flags, state.imported), working: false }
        default:
          return state
      }
    }
  }
}
