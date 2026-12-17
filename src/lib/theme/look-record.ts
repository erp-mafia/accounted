import type { CustomPalette } from './custom-palette'

/** A palette a person made, as the account keeps it: under its id. */
export type LookPalette = Omit<CustomPalette, 'id'>

/**
 * The look on a person's account (user_preferences.ui_state.look): the chosen
 * palette and the palettes they made. Each browser shows a copy of it
 * (account-look.ts), so a page still opens in the right colours at once.
 */
export interface AccountLook {
  /** When it was saved, by the server's clock and always later than before: tells a newer look from an older one. */
  rev: number
  /** A shipped palette, or `custom:<id>`. */
  palette?: string
  palettes?: Record<string, LookPalette>
  /** The number of the last change taken from each browser, and its rev: one that comes again is not made twice. */
  seen?: Record<string, [n: number, rev: number]>
}

/**
 * A change to the look: only what changed, so two devices never write over
 * each other's palettes. A palette set to null is removed.
 */
export interface LookPatch {
  palette?: string
  palettes?: Record<string, LookPalette | null>
  /** What a browser had before the look was saved on the account: its choice counts only when the account has none. */
  first?: true
}

/** A change on its way to the account. */
export interface LookChange extends LookPatch {
  /** Whose it is (look-owner.ts). */
  owner: string
  /** `<browser>:<n>`: a browser numbers its changes and sends them in order. It stays when a change is sent again. */
  id: string
}

/** The person a page was loaded for, and the look on their account: null when they have none, undefined when it could not be read. */
export interface LookAccount {
  owner: string
  look: AccountLook | null | undefined
}

/** A look, or a change not sent yet, with a later change on top. A removed palette stays as null. */
export function mergeLook(base: LookPatch, patch: LookPatch): LookPatch {
  const palette = patch.first ? (base.palette ?? patch.palette) : (patch.palette ?? base.palette)
  return {
    ...(palette ? { palette } : {}),
    ...(base.palettes || patch.palettes ? { palettes: { ...base.palettes, ...patch.palettes } } : {}),
  }
}

/** How many browsers a look remembers: those that saved last. */
const BROWSERS = 30

/** The account's look with a change made to it. A change that is in it already alters nothing. */
export function lookWith(current: AccountLook | undefined, { id, owner: _owner, ...patch }: LookChange, now: number): AccountLook {
  const [browser, n] = id.split(':')
  const last = current?.seen?.[browser]
  if (current && last && Number(n) <= last[0]) return current
  const rev = Math.max(now, (current?.rev ?? 0) + 1)
  const seen: NonNullable<AccountLook['seen']> = { ...current?.seen, [browser]: [Number(n), rev] }
  const { palette, palettes } = mergeLook(current ?? {}, patch)
  const kept = Object.entries(palettes ?? {}).filter((entry): entry is [string, LookPalette] => entry[1] !== null)
  return {
    rev,
    ...(palette ? { palette } : {}),
    palettes: Object.fromEntries(kept),
    seen: Object.fromEntries(Object.entries(seen).sort(([, a], [, b]) => b[1] - a[1]).slice(0, BROWSERS)),
  }
}
