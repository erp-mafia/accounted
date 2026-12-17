'use client'

import { useTranslations } from 'next-intl'
import { customPaletteOf } from '@/lib/theme/custom-palette'
import { usePaletteState } from '@/lib/theme/palette-store'
import { isPalette } from '@/lib/theme/palettes'

/** The chosen palette's name as the person sees it: a shipped palette's label, or the name they gave their own. */
export function usePaletteLabel(): string {
  const tSettings = useTranslations('settings')
  const { palette, customPalettes } = usePaletteState()
  return customPaletteOf(palette, customPalettes)?.name ?? tSettings(`palette_${isPalette(palette) ? palette : 'neutral'}`)
}
