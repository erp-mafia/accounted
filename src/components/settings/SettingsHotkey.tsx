'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { readLastSettingsPath } from '@/lib/navigation/last-settings'

/**
 * Global ⌘, / Ctrl+, shortcut to open settings (mirrors CommandPalette's ⌘K).
 * Opens the settings page the person last had open (lib/navigation/last-settings.ts),
 * or /settings the first time.
 */
export function SettingsHotkey() {
  const router = useRouter()

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault()
        router.push(readLastSettingsPath() ?? '/settings')
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [router])

  return null
}
