'use client'

import { useCallback, useEffect, useRef } from 'react'
import { useUiState } from '@/lib/hooks/use-ui-state'
import { saveUiState } from '@/lib/ui-state/client'
import { createOrderedSave } from '@/lib/ui-state/ordered-save'

// One queue for the tab, past every document and remount: an open and a
// close sent close together are stored in the order they were made.
const saveBookingFold = createOrderedSave<boolean>((inkorg_booking_open) => saveUiState({ inkorg_booking_open }))

// The tab's own last toggle. It outranks the stored value, which can still be
// the one read before the toggle (the layout's seed, or a read in flight):
// a fold closed early is not opened again by the next mount.
let toggledInTab: boolean | null = null

/**
 * The focus view's "Så bokförs den" fold, kept as the person last left it
 * (user_preferences.ui_state.inkorg_booking_open, so on every device and past
 * a sign-out): whoever opens the lines to check them before booking sees them
 * open on every document after; whoever never opens them keeps the fold
 * closed. `open` and `setOpen` are the page's own fold state; the returned
 * toggle takes the fold's place of setOpen.
 */
export function useBookingFoldMemory(open: boolean, setOpen: (open: boolean) => void): (open: boolean) => void {
  const { uiState, loaded, mutate } = useUiState()
  // Seeded once per mount from the choice (this tab's toggle first, else the
  // stored one); a toggle after that wins. Seeding only ever opens the fold.
  const seeded = useRef(false)
  useEffect(() => {
    if (seeded.current) return
    const choice = toggledInTab ?? (loaded ? uiState?.inkorg_booking_open === true : null)
    if (choice === null) return
    seeded.current = true
    if (choice && !open) setOpen(true)
  }, [loaded, uiState?.inkorg_booking_open, open, setOpen])

  return useCallback(
    (next: boolean) => {
      seeded.current = true
      toggledInTab = next
      setOpen(next)
      // Cosmetic: a refused save is not put back; the next toggle stores it again.
      void saveBookingFold(next, () => {})
      void mutate((current) => (current ? { ...current, inkorg_booking_open: next } : current), { revalidate: false })
    },
    [setOpen, mutate],
  )
}
