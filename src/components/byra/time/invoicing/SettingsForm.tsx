'use client'

import { useId, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFailure, DialogFooter, DialogHeader, DialogTitle, useDialogFailure } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RowFailure } from '@/components/ui/row-failure'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { TimeInvoicingPageData } from '@/lib/byra/time/invoicing/page'
import { numberText, typedNumber } from './price-text'
import { useInvoicingCalls } from './use-invoicing-calls'

type Props = Pick<TimeInvoicingPageData, 'companies' | 'settings'>

/** The firm's own company and hourly price: the two fields, and their save. */
function useSettingsForm({ companies, settings }: Props) {
  const t = useTranslations('byra_time_invoicing')
  const locale = useLocale()
  const router = useRouter()
  const id = useId()
  const { saveSettings } = useInvoicingCalls()
  // The firm's own company is the one that is no client of its; with several, the person says which.
  const own = companies.filter((company) => !company.isClient)
  const [companyId, setCompanyId] = useState(settings?.company_id ?? (own.length === 1 ? own[0]!.id : ''))
  const [rateText, setRateText] = useState(numberText(settings?.default_hourly_rate, locale))
  const [saving, setSaving] = useState(false)
  const [tried, setTried] = useState(false)
  const rate = typedNumber(rateText, locale)

  /** Null when saved, else why not; undefined when the fields say it themselves. */
  async function save(): Promise<string | null | undefined> {
    if (!companyId || rate === undefined) {
      setTried(true)
      return undefined
    }
    setSaving(true)
    const { failure } = await saveSettings({ company_id: companyId, default_hourly_rate: rate })
    setSaving(false)
    if (!failure) router.refresh()
    return failure
  }

  const fields = (
    <>
      <div className="space-y-2">
        <Label htmlFor={`${id}-company`}>{t('settings_company')}</Label>
        <Select value={companyId} onValueChange={setCompanyId}>
          <SelectTrigger id={`${id}-company`} aria-invalid={tried && !companyId} data-ph-mask="">
            <SelectValue placeholder={t('settings_company_placeholder')} />
          </SelectTrigger>
          <SelectContent>
            {companies.map((company) => (
              <SelectItem key={company.id} value={company.id}>
                {company.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${id}-rate`}>{t('settings_rate')}</Label>
        <Input
          id={`${id}-rate`}
          value={rateText}
          inputMode="decimal"
          autoComplete="off"
          className="tabular-nums"
          placeholder={t('settings_rate_placeholder')}
          aria-invalid={tried && rate === undefined}
          onChange={(e) => setRateText(e.target.value)}
        />
        <p className={tried && rate === undefined ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>{tried && rate === undefined ? t('bad_price') : t('settings_rate_hint')}</p>
      </div>
    </>
  )
  return { fields, saving, save }
}

/** The first visit: two fields where the list will stand. */
export function InvoicingSetup(props: Props) {
  const t = useTranslations('byra_time_invoicing')
  const { fields, saving, save } = useSettingsForm(props)
  const [failure, setFailure] = useState<string | null>(null)
  return (
    <form
      className="mx-auto w-full max-w-sm space-y-4 pt-10"
      onSubmit={(e) => {
        e.preventDefault()
        setFailure(null)
        void save().then((refused) => setFailure(refused ?? null))
      }}
    >
      <h2 className="text-base font-medium text-strong">{t('setup_title')}</h2>
      {fields}
      <RowFailure>{failure}</RowFailure>
      <Button type="submit" size="toolbar" loading={saving}>
        {t('setup_action')}
      </Button>
    </form>
  )
}

export function InvoicingSettingsDialog({ open, onOpenChange, ...props }: Props & { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('byra_time_invoicing')
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('settings_title')}</DialogTitle>
        </DialogHeader>
        <SettingsDialogForm {...props} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function SettingsDialogForm({ onDone, ...props }: Props & { onDone: () => void }) {
  const t = useTranslations('byra_time_invoicing')
  const { fields, saving, save } = useSettingsForm(props)
  const [failure, setFailure] = useDialogFailure()
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        setFailure(null)
        void save().then((refused) => (refused === null ? onDone() : refused && setFailure(refused)))
      }}
    >
      {fields}
      <DialogFooter>
        {failure && <DialogFailure>{failure}</DialogFailure>}
        <Button type="button" variant="ghost" disabled={saving} onClick={onDone}>
          {t('cancel')}
        </Button>
        <Button type="submit" loading={saving}>
          {t('save')}
        </Button>
      </DialogFooter>
    </form>
  )
}
