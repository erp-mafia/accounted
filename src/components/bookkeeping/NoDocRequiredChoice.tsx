'use client'

import { useId } from 'react'
import { useTranslations } from 'next-intl'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'

interface Props {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  reason: string
  onReasonChange: (reason: string) => void
  disabled?: boolean
}

/**
 * "Inget underlag krävs" chosen before a verifikat is posted (Ny verifikation,
 * Bokför från mall): off until the person turns it on, with the same optional
 * reason (max 200 characters) as the list's switch. The caller sends it with
 * the posting, never with a draft, and the route marks the verifikat it posts.
 */
export default function NoDocRequiredChoice({ checked, onCheckedChange, reason, onReasonChange, disabled }: Props) {
  const t = useTranslations('journal_list')
  const fieldId = useId()
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Switch id={`${fieldId}-switch`} checked={checked} onCheckedChange={onCheckedChange} disabled={disabled} />
        <Label htmlFor={`${fieldId}-switch`} className="cursor-pointer text-sm">
          {t('no_doc_required_toggle')}
        </Label>
      </div>
      {checked && (
        <div>
          <Label htmlFor={`${fieldId}-reason`} className="text-xs text-muted-foreground">
            {t('no_doc_required_reason_add')}
          </Label>
          <Input
            id={`${fieldId}-reason`}
            value={reason}
            onChange={(e) => onReasonChange(e.target.value)}
            placeholder={t('no_doc_required_reason_placeholder')}
            maxLength={200}
            className="mt-1 h-8 max-w-sm"
            disabled={disabled}
          />
        </div>
      )}
    </div>
  )
}
