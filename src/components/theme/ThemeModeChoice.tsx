'use client'

import { useSyncExternalStore } from 'react'
import { useTranslations } from 'next-intl'
import { useTheme } from 'next-themes'
import { ComputerDesktopIcon, MoonIcon, SunIcon } from '@/components/icons'
import { SettingsSeg } from '@/components/settings/SettingsRows'

type Mode = 'light' | 'dark' | 'system'

const noSubscription = () => () => {}

/**
 * Light, dark or the computer's own setting, for the whole app: the one
 * control behind Settings and the onboarding's Ditt utseende. Drawn unseen
 * until the browser's stored choice is known (next-themes reads it only
 * there): it keeps its size, and no wrong choice shows as picked.
 */
export function ThemeModeChoice({ 'aria-label': ariaLabel, systemHint }: { 'aria-label': string; systemHint?: string }) {
  const tCommon = useTranslations('common')
  const { theme, setTheme } = useTheme()
  const mounted = useSyncExternalStore(noSubscription, () => true, () => false)
  const option = (value: Mode, Icon: typeof SunIcon, label: string, title?: string) => ({
    value,
    label: (
      <span className="inline-flex items-center gap-1.5" title={title}>
        <Icon className="h-3.5 w-3.5" />
        {label}
      </span>
    ),
  })
  return (
    <div className={mounted ? 'contents' : 'invisible contents'}>
      <SettingsSeg<string>
        value={mounted ? (theme ?? 'system') : 'system'}
        onChange={setTheme}
        aria-label={ariaLabel}
        options={[
          option('light', SunIcon, tCommon('theme_light')),
          option('dark', MoonIcon, tCommon('theme_dark')),
          option('system', ComputerDesktopIcon, tCommon('theme_system'), systemHint),
        ]}
      />
    </div>
  )
}
