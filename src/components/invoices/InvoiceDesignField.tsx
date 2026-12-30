'use client'

import { useId } from 'react'
import { useTranslations } from 'next-intl'
import { HelpPopover } from '@/components/ui/help-popover'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useInvoiceDesigns } from '@/lib/reference-data/hooks'
import type { InvoiceDesign } from '@/types'

/** The standard look has no id of its own, and a select needs a value for it. */
const STANDARD = '__standard__'

/** The designs a document can be given: the live ones, and the archived one it already has. */
export function useOfferedInvoiceDesigns(current: string | null | undefined): InvoiceDesign[] {
  const { designs } = useInvoiceDesigns()
  return designs.filter((design) => design.archived_at === null || design.id === current)
}

/**
 * Which of the company's looks a document prints in. Nothing at all for a
 * company with only the standard one, so it never meets a choice it lacks.
 */
export function InvoiceDesignField({
  value,
  onChange,
  labelClassName,
}: {
  /** Null is the standard look. */
  value: string | null | undefined
  onChange: (designId: string | null) => void
  labelClassName?: string
}) {
  const t = useTranslations('invoice_designs')
  const id = useId()
  const designs = useOfferedInvoiceDesigns(value)
  if (designs.length === 0) return null

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1">
        <Label htmlFor={id} className={labelClassName}>
          {t('field_label')}
        </Label>
        <HelpPopover className="shrink-0">{t('field_help')}</HelpPopover>
      </div>
      <Select value={value ?? STANDARD} onValueChange={(next) => onChange(next === STANDARD ? null : next)}>
        <SelectTrigger id={id} className="text-[13px]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={STANDARD}>{t('standard')}</SelectItem>
          {designs.map((design) => (
            <SelectItem key={design.id} value={design.id}>
              {design.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
