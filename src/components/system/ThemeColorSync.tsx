'use client'

import { useEffect } from 'react'
import { PALETTE_CHANGE_EVENT } from '@/lib/theme/palettes'

/**
 * Mirrors the app's real background into <meta name="theme-color"> so the
 * browser chrome (iOS status bar, Android address bar) always matches what
 * is on screen. A static viewport color cannot: dark mode is a class toggle
 * (next-themes) and color palettes swap --background at runtime via
 * data-palette, both on <html>; a change between two palettes a person made
 * leaves data-palette as it was, and comes as PALETTE_CHANGE_EVENT.
 */
export function ThemeColorSync() {
  useEffect(() => {
    const root = document.documentElement
    const sync = () => {
      const bg = getComputedStyle(root).getPropertyValue('--background').trim()
      if (!bg) return
      document
        .querySelector('meta[name="theme-color"]')
        ?.setAttribute('content', `hsl(${bg})`)
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(root, { attributes: true, attributeFilter: ['class', 'data-palette'] })
    window.addEventListener(PALETTE_CHANGE_EVENT, sync)
    return () => {
      observer.disconnect()
      window.removeEventListener(PALETTE_CHANGE_EVENT, sync)
    }
  }, [])
  return null
}
