'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { PlusIcon } from '@/components/icons'
import { SettingsGroup, SettingsRow, SettingsRowEnd, SettingsRowNote } from '@/components/settings/SettingsRows'
import { VatRegistrationDialog } from '@/components/settings/VatRegistrationDialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { LoadError } from '@/components/ui/empty-state'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { panelRequest } from '@/lib/browser/panel-request'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { getCountryName } from '@/lib/vat/country-codes'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'

/**
 * The VAT numbers the company holds in other countries, under Inställningar,
 * Moms och skatt: one row per country, opened in a dialog that also places
 * the accounts (lib/vat/vat-registrations.ts).
 */
export function VatRegistrationsPanel() {
  const t = useTranslations('vat_registrations')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const { canWrite, lockedTitle } = useViewerLock()
  /** Null until read. */
  const [registrations, setRegistrations] = useState<VatRegistrationDto[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  /** The registration in the dialog, or 'new'. */
  const [open, setOpen] = useState<VatRegistrationDto | 'new' | null>(null)

  useEffect(() => {
    let cancelled = false
    void panelRequest<{ data?: { registrations?: VatRegistrationDto[] } }>({
      url: '/api/vat/registrations?include_archived=true',
      method: 'GET',
    }).then((result) => {
      if (cancelled) return
      const rows = result.ok ? result.data?.data?.registrations : undefined
      setFailed(!rows)
      if (rows) setRegistrations(rows)
    })
    return () => {
      cancelled = true
    }
  }, [attempt])

  const saved = () => {
    setAttempt((current) => current + 1)
    // The save may have added accounts, and gives the sales accounts their VAT code.
    void invalidateReferenceData('ref:accounts')
  }

  return (
    <SettingsGroup label={t('title')} help={t('help')}>
      {/* Also over rows already read: a refresh after a save can fail, and the rows are then the old ones. */}
      {failed && (
        <LoadError title={t('load_failed')} onRetry={() => setAttempt((current) => current + 1)} className="pt-4" />
      )}
      {!(failed && registrations === null) && (
        <>
          {(registrations ?? []).map((registration) => (
            <SettingsRow key={registration.vat_registration_id} label={getCountryName(registration.country, locale)}>
              <SettingsRowNote fill className="tabular-nums">
                <span data-ph-mask="">{registration.vat_number}</span>
              </SettingsRowNote>
              <SettingsRowEnd>
                {registration.archived ? (
                  <span className="text-xs text-muted-foreground">{t('archived')}</span>
                ) : registration.missing_accounts.length > 0 ? (
                  <Badge variant="warning">{t('accounts_missing')}</Badge>
                ) : null}
                <Button variant="outline" onClick={() => setOpen(registration)}>
                  {t('edit')}
                </Button>
              </SettingsRowEnd>
            </SettingsRow>
          ))}
          <div className="px-1 pt-3">
            <Button
              variant="outline"
              onClick={() => setOpen('new')}
              disabled={!canWrite || registrations === null}
              title={lockedTitle}
            >
              <PlusIcon className="h-4 w-4" />
              {t('add')}
            </Button>
          </div>
        </>
      )}
      {open !== null && (
        <VatRegistrationDialog
          registration={open === 'new' ? null : open}
          registeredCountries={(registrations ?? []).filter((row) => !row.archived).map((row) => row.country)}
          onClose={() => setOpen(null)}
          onSaved={saved}
        />
      )}
    </SettingsGroup>
  )
}
