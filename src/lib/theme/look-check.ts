import type { LookAccount } from './look-record'
import { ACCOUNT_LOOK_KEY, ACCOUNT_LOOK_UNSAVED_KEY } from './palettes'

/** What ACCOUNT_LOOK_KEY holds: whose look this browser shows, and which. */
export function lookMark(owner: string, rev: number): string {
  return `${owner}:${rev}`
}

/**
 * Whether this browser shows the account's look and has nothing waiting for
 * it, so account-look.ts need not load. Small on purpose: every signed-in
 * page ships it (components/theme/AccountLookProvider.tsx).
 */
export function lookIsCurrent({ owner, look }: LookAccount): boolean {
  try {
    return (
      window.localStorage.getItem(ACCOUNT_LOOK_KEY) === lookMark(owner, look?.rev ?? 0) &&
      !window.localStorage.getItem(ACCOUNT_LOOK_UNSAVED_KEY)?.includes(owner)
    )
  } catch {
    // Storage blocked: only the account knows the look, if anyone does.
    return !look
  }
}
