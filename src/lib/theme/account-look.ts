import { saveUiState } from '@/lib/ui-state/client'
import { newCustomPaletteId, validPalettes, type CustomPalette } from './custom-palette'
import { lookMark } from './look-check'
import { mergeLook, type AccountLook, type LookAccount, type LookPalette, type LookPatch } from './look-record'
import { changeCustomPalettes, getPaletteState, isPaletteStateStored, replacePaletteState, setPalette } from './palette-store'
import { ACCOUNT_LOOK_BROWSER_KEY, ACCOUNT_LOOK_KEY, ACCOUNT_LOOK_UNSAVED_KEY, DEFAULT_PALETTE, type PaletteChoice } from './palettes'

/**
 * The look follows the person's account. A change is made in this browser at
 * once (palette-store.ts), then saved on the account (POST /api/user/ui-state)
 * as just that change. The browser keeps a copy, marked with whose it is and
 * which (ACCOUNT_LOOK_KEY); a page that loads with a newer one takes it.
 *
 * What could not be saved waits in storage under its owner and goes up with
 * their next change or next load. So being offline, closing the page or
 * signing out loses nothing, and nothing is saved for the next person here.
 */

/** Wait this long after a choice, so stepping through the tiles with the arrow keys is one save. */
const CHOICE_WAIT_MS = 600

/** A change that is not on the account yet, as far as this browser knows. */
interface Waiting {
  id: string
  patch: LookPatch
  /** It has been sent, and may be on the account though no answer came: nothing is added to it. */
  sent?: true
}

/** The person this page was loaded for; nobody on a page without an account. */
let owner: string | null = null
/** What waits, when storage would not take it (blocked or full): then newer than what is stored. */
let kept: string | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let sending: Promise<void> | null = null

function readText(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    // Storage blocked: as if nothing were there.
    return null
  }
}

function writeText(key: string, text: string | null): boolean {
  try {
    if (text === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, text)
    return true
  } catch {
    // Storage blocked or full: the caller keeps what matters in this tab.
    return false
  }
}

/** What waits in this browser, by whose it is, oldest first. */
function everyonesWaiting(): Record<string, Waiting[]> {
  const text = kept ?? readText(ACCOUNT_LOOK_UNSAVED_KEY)
  if (!text) return {}
  try {
    const all: unknown = JSON.parse(text)
    return all && typeof all === 'object' ? (all as Record<string, Waiting[]>) : {}
  } catch {
    // Not what this file wrote (edited by hand, or cut short): nothing waits.
    return {}
  }
}

function waiting(): Waiting[] {
  const mine = owner ? everyonesWaiting()[owner] : undefined
  return Array.isArray(mine) ? mine : []
}

function keepWaiting(changes: Waiting[]): void {
  if (!owner) return
  const { [owner]: _mine, ...all } = everyonesWaiting()
  if (changes.length > 0) all[owner] = changes
  const text = Object.keys(all).length > 0 ? JSON.stringify(all) : null
  kept = writeText(ACCOUNT_LOOK_UNSAVED_KEY, text) ? null : text
}

/** The id of this browser's next change (LookChange). */
function nextId(): string {
  const [browser, n] = readText(ACCOUNT_LOOK_BROWSER_KEY)?.split(':') ?? []
  const id = browser && Number(n) ? `${browser}:${Number(n) + 1}` : firstId()
  // A number that could not be kept would come again: then under a new name.
  return writeText(ACCOUNT_LOOK_BROWSER_KEY, id) ? id : firstId()
}

/** Not crypto.randomUUID: a browser has it only over https, and the app also runs on a local network without. */
const firstId = () => `${newCustomPaletteId([])}:1`

/** Adds a change to what waits: to the last one when that has not been sent, else after it. */
function addWaiting(patch: LookPatch): void {
  const changes = waiting()
  const last = changes.at(-1)
  if (last && !last.sent && !last.patch.first) keepWaiting([...changes.slice(0, -1), { ...last, patch: mergeLook(last.patch, patch) }])
  else keepWaiting([...changes, { id: nextId(), patch }])
}

/** Whose look this browser shows, and which; null before the first time. */
function mark(): { owner: string; rev: number } | null {
  const [whose, rev] = readText(ACCOUNT_LOOK_KEY)?.split(':') ?? []
  return whose && rev ? { owner: whose, rev: Number(rev) || 0 } : null
}

/** Makes this browser show a look from the account, with what still waits on top. */
function take(look: AccountLook | null | undefined): void {
  const { palette, palettes } = waiting().reduce<LookPatch>((shown, { patch }) => mergeLook(shown, patch), look ?? {})
  replacePaletteState({
    palette: (palette ?? DEFAULT_PALETTE) as PaletteChoice,
    customPalettes: validPalettes(Object.entries(palettes ?? {}).map(([id, p]) => ({ ...p, id }))),
  })
  // A copy that storage had no room for is theirs, but not up to date: the next load takes it again.
  if (owner) writeText(ACCOUNT_LOOK_KEY, lookMark(owner, isPaletteStateStored() ? (look?.rev ?? 0) : 0))
}

const record = ({ id: _id, ...palette }: CustomPalette): LookPalette => palette

/** The palettes that differ from before, by id; a removed one is null. */
function differing(before: readonly CustomPalette[], after: readonly CustomPalette[]): NonNullable<LookPatch['palettes']> {
  const was = new Map(before.map((p) => [p.id, JSON.stringify(p)]))
  const out: NonNullable<LookPatch['palettes']> = {}
  for (const p of after) if (was.get(p.id) !== JSON.stringify(p)) out[p.id] = record(p)
  for (const p of before) if (!after.some((a) => a.id === p.id)) out[p.id] = null
  return out
}

async function send(): Promise<void> {
  for (let [change] = waiting(); owner && change; [change] = waiting()) {
    const { id } = change
    keepWaiting(waiting().map((c) => (c.id === id ? { ...c, sent: true } : c)))
    let response: Response
    try {
      response = await saveUiState({ look: { ...change.patch, id, owner } })
    } catch {
      // Offline: it waits for the next change or the next load.
      return
    }
    // 400: the server will never take it, and waiting would send it again on every load.
    if (!response.ok && response.status !== 400) return
    keepWaiting(waiting().filter((c) => c.id !== id))
    if (!response.ok) continue
    const saved = (await response.json()) as { data?: { ui_state?: { look?: AccountLook } } }
    const look = saved.data?.ui_state?.look
    // An answer that was overtaken by another tab's is the older one.
    if (look && look.rev >= (mark()?.rev ?? 0)) take(look)
  }
}

/** Sends what waits, one save at a time. */
function sendWaiting(): Promise<void> {
  clearTimeout(timer)
  sending ??= send().finally(() => {
    sending = null
  })
  return sending
}

/**
 * Makes sure this browser shows the look of the person the page was loaded
 * for, and sends what waits. Right away, so nobody sees or changes another
 * person's palettes; safe to call again, with an older page's look too.
 */
export function settleLook(account: LookAccount): Promise<void> {
  const { look } = account
  owner = account.owner
  const shown = mark()
  if (!shown) {
    // The first time here: what was made before the look was saved on the account goes up to it.
    const { palette, customPalettes } = getPaletteState()
    const own = customPalettes.filter((p) => !look?.palettes?.[p.id])
    const choice = palette === DEFAULT_PALETTE ? {} : { palette }
    if (own.length > 0 || choice.palette) addWaiting({ first: true, ...choice, palettes: differing([], own) })
  }
  // This browser's own from before, with a look that could not be read: it stays as it is, and is theirs from now on.
  if (!shown && look === undefined) writeText(ACCOUNT_LOOK_KEY, lookMark(owner, 0))
  else if (!shown || shown.owner !== owner || (look?.rev ?? 0) > shown.rev) take(look)
  return waiting().length > 0 ? sendWaiting() : Promise.resolve()
}

function save(patch: LookPatch, waitMs: number): void {
  if (!owner) return
  addWaiting(patch)
  clearTimeout(timer)
  if (waitMs) timer = setTimeout(() => void sendWaiting(), waitMs)
  else void sendWaiting()
}

/** Chooses a palette, here and on the account. */
export function choosePalette(choice: PaletteChoice): void {
  setPalette(choice)
  save({ palette: getPaletteState().palette }, CHOICE_WAIT_MS)
}

/** Changes the palettes this person made, and with `choose` which one is chosen, here and on the account. */
export function changePalettes(change: (now: CustomPalette[]) => CustomPalette[], choose?: PaletteChoice): void {
  const before = getPaletteState()
  changeCustomPalettes(change, choose)
  const after = getPaletteState()
  save(
    {
      // Only a palette someone chose. That a removed one falls back to the
      // default is no choice, and another device may have made one since.
      ...(choose ? { palette: after.palette } : {}),
      palettes: differing(before.customPalettes, after.customPalettes),
    },
    0,
  )
}
