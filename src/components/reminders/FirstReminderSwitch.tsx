'use client'

import { useId } from 'react'
import { useTranslations } from 'next-intl'
import { Switch } from '@/components/ui/switch'

/**
 * "Skicka första påminnelsen automatiskt", with what it means either way
 * under it. The same row when reminders are turned on, where it starts on,
 * and afterwards in the sheet (AutomaticRemindersControl).
 */
export function FirstReminderSwitch({
  checked,
  onCheckedChange,
  disabled,
}: {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  disabled?: boolean
}) {
  const t = useTranslations('reminders_setup')
  const id = useId()
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={id} className="text-[13px]">
          {t('first_label')}
        </label>
        <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} disabled={disabled} aria-describedby={`${id}-help`} />
      </div>
      <p id={`${id}-help`} className="text-xs leading-relaxed text-muted-foreground">
        {checked ? t('first_help_on') : t('first_help_off')}
      </p>
    </div>
  )
}
