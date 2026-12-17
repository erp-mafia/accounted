import { useSyncExternalStore } from 'react'
import { customPaletteCss, customPaletteOf, generatePalette, inOrderMade, readCustomPalettes, type CustomPalette } from './custom-palette'
import { putPalette } from './palette-page'
import {
  CUSTOM_PALETTES_STORAGE_KEY,
  DEFAULT_PALETTE,
  PALETTE_CHANGE_EVENT,
  PALETTE_STORAGE_KEY,
  isPalette,
  type PaletteChoice,
} from './palettes'

export interface PaletteState {
  /** The chosen palette: always a shipped one or a palette in `customPalettes`. */
  palette: PaletteChoice
  /** The palettes this person made, in the order they were made. */
  customPalettes: CustomPalette[]
}

const NOTHING_CHOSEN: PaletteState = { palette: DEFAULT_PALETTE, customPalettes: [] }

/** The two stored texts, both null where the browser will not open storage (blocked site data). */
function stored(): { choice: string | null; list: string | null } {
  try {
    return {
      choice: window.localStorage.getItem(PALETTE_STORAGE_KEY),
      list: window.localStorage.getItem(CUSTOM_PALETTES_STORAGE_KEY),
    }
  } catch {
    // Nothing to read: the default palette, as on the server.
    return { choice: null, list: null }
  }
}

/**
 * The state of this tab, and the stored texts it goes with: what they say, or
 * a change storage would not take (blocked or full). Either way it holds until
 * they change, so a choice made in another tab is never missed.
 */
let held: { choice: string | null; list: string | null; state: PaletteState } | null = null

/** A stored choice as this build reads it: a shipped palette or one in the list, else the default. */
function resolveChoice(value: unknown, palettes: readonly CustomPalette[]): PaletteChoice {
  return isPalette(value) || customPaletteOf(value, palettes) ? (value as PaletteChoice) : DEFAULT_PALETTE
}

export function getPaletteState(): PaletteState {
  const { choice, list } = stored()
  if (!held || held.choice !== choice || held.list !== list) {
    const customPalettes = readCustomPalettes(list)
    const palette = resolveChoice(choice, customPalettes)
    // Nothing chosen or made: the server's own object, so nothing is drawn again after hydration.
    const state = palette === DEFAULT_PALETTE && customPalettes.length === 0 ? NOTHING_CHOSEN : { palette, customPalettes }
    held = { choice, list, state }
  }
  return held.state
}

/** Puts the chosen palette on the page; one a person made is drawn from its two colours. */
export function showChosenPalette(): void {
  const { palette, customPalettes } = getPaletteState()
  const custom = customPaletteOf(palette, customPalettes)
  if (custom) putPalette({ id: custom.id, css: customPaletteCss(generatePalette(custom.main, custom.background)) })
  else putPalette(isPalette(palette) ? palette : DEFAULT_PALETTE)
}

function save(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Blocked or full: the change holds in this tab (see held).
  }
}

/** Saves a choice the next load can find: not a palette whose list storage would not take. */
function saveChoice(palette: PaletteChoice): void {
  if (isPalette(palette) || customPaletteOf(palette, readCustomPalettes(stored().list))) save(PALETTE_STORAGE_KEY, palette)
}

function hold(state: PaletteState): void {
  held = { ...stored(), state }
  showChosenPalette()
}

/** Chooses a palette in this browser. The one already chosen is put on the page again, should the page have missed it. */
export function setPalette(choice: PaletteChoice): void {
  const { customPalettes } = getPaletteState()
  const palette = resolveChoice(choice, customPalettes)
  saveChoice(palette)
  hold({ palette, customPalettes })
}

/**
 * Changes the palettes in this browser (add, change, remove, undo), from the
 * list as it is now, another tab's changes included, and, given `choose`,
 * chooses that palette in the same change. When the chosen palette is no
 * longer in the list, the default is chosen.
 */
export function changeCustomPalettes(change: (now: CustomPalette[]) => CustomPalette[], choose?: PaletteChoice): void {
  const now = getPaletteState()
  store(choose ?? now.palette, inOrderMade(change(now.customPalettes)))
}

/** Puts another state in place of this one, when it is another (the account's look, account-look.ts). */
export function replacePaletteState(next: PaletteState): void {
  const now = getPaletteState()
  const same = JSON.stringify(now.customPalettes) === JSON.stringify(next.customPalettes) && now.palette === resolveChoice(next.palette, next.customPalettes)
  if (!same) store(next.palette, next.customPalettes)
}

/** Whether the next load would show the same: storage took the state, or never had to. */
export function isPaletteStateStored(): boolean {
  const { palette, customPalettes } = getPaletteState()
  const { choice, list } = stored()
  const listed = readCustomPalettes(list)
  return JSON.stringify(listed) === JSON.stringify(customPalettes) && resolveChoice(choice, listed) === palette
}

function store(choice: PaletteChoice, customPalettes: CustomPalette[]): void {
  const palette = resolveChoice(choice, customPalettes)
  save(CUSTOM_PALETTES_STORAGE_KEY, JSON.stringify(customPalettes))
  saveChoice(palette)
  hold({ palette, customPalettes })
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(PALETTE_CHANGE_EVENT, onChange)
  window.addEventListener('storage', onChange)
  return () => {
    window.removeEventListener(PALETTE_CHANGE_EVENT, onChange)
    window.removeEventListener('storage', onChange)
  }
}

/** The chosen palette and the palettes this person made, kept current. Change them through account-look.ts, which saves them too. */
export function usePaletteState(): PaletteState {
  return useSyncExternalStore(subscribe, getPaletteState, () => NOTHING_CHOSEN)
}
