'use client'

import { createContext, useContext, useEffect, type ReactNode } from 'react'
import { lookIsCurrent } from '@/lib/theme/look-check'
import type { LookAccount } from '@/lib/theme/look-record'

const AccountLookContext = createContext<LookAccount | null>(null)

/** The person this page was loaded for and the look on their account; null on a page without one. */
export function useLookAccount(): LookAccount | null {
  return useContext(AccountLookContext)
}

/**
 * The look follows the person's account: when this browser does not show it,
 * or has something waiting for it, lib/theme/account-look.ts is loaded to
 * bring the two together. The palette choices do that themselves, before they
 * show (PaletteChoices).
 */
export function AccountLookProvider({ account, children }: { account: LookAccount; children: ReactNode }) {
  useEffect(() => {
    if (lookIsCurrent(account)) return
    import('@/lib/theme/account-look').then(
      ({ settleLook }) => settleLook(account),
      () => {
        // Not loaded (offline, or a file replaced by a deploy): the next load does it.
      },
    )
  }, [account])
  return <AccountLookContext.Provider value={account}>{children}</AccountLookContext.Provider>
}
