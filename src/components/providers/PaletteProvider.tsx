'use client'

import { useEffect, type ReactNode } from 'react'
import { paletteInitScript } from '@/lib/theme/palette-init-script'
import { followStoredPalette } from '@/lib/theme/palette-page'
import { CUSTOM_PALETTES_STORAGE_KEY, PALETTE_STORAGE_KEY } from '@/lib/theme/palettes'

/**
 * The colour palette on every page: the no-flash script puts the stored one on
 * <html> before the first paint, and this keeps it in step with storage after
 * that. Once per load it draws a palette a person made from its two colours
 * again (the script used the last load's copy), and it follows a choice made
 * in another tab. Choosing and making palettes is lib/theme/palette-store.ts.
 */
export function PaletteProvider({
  children,
  nonce,
}: {
  children: ReactNode
  /** The request's CSP nonce (root layout): the no-flash script needs it. */
  nonce?: string
}) {
  useEffect(() => {
    void followStoredPalette()
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === PALETTE_STORAGE_KEY || event.key === CUSTOM_PALETTES_STORAGE_KEY) void followStoredPalette()
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  return (
    <>
      {/* The strict script-src only runs this inline script with the
          request's nonce. Server render only, as next-themes does: the
          browser hides the attribute once the script has run, and a client
          render stamping it back would expose the value in the DOM. The
          script's text is the server's too, so no page ships it as JavaScript. */}
      <script
        suppressHydrationWarning
        nonce={typeof window === 'undefined' ? nonce : ''}
        dangerouslySetInnerHTML={{ __html: typeof window === 'undefined' ? paletteInitScript() : '' }}
      />
      {children}
    </>
  )
}
