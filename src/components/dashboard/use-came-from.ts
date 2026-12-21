'use client'

import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { CAME_FROM, CAME_FROM_PARAM, cameFromOf, type CameFrom } from '@/lib/navigation/came-from'

export interface CameFromBack {
  from: CameFrom
  href: string
  /** The page's name as its menu row says it: "Källor", "Inkorg". */
  label: string
}

/**
 * The way back to the page this one was opened from (?fran=kallor,
 * lib/navigation/came-from.ts), named as that page's menu row is; null when
 * the address names none, and the page's own way back stands.
 */
export function useCameFrom(): CameFromBack | null {
  const searchParams = useSearchParams()
  const tSettings = useTranslations('settings_nav')
  const tNav = useTranslations('nav')
  const from = cameFromOf(searchParams.get(CAME_FROM_PARAM))
  if (!from) return null
  return { from, href: CAME_FROM[from].href, label: from === 'inkorg' ? tNav('v3_decision_inbox') : tSettings('ways_in') }
}
