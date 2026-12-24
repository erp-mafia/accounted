'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Switch } from '@/components/ui/switch'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { HelpPopover } from '@/components/ui/help-popover'
import { SettingsGroup } from '@/components/settings/SettingsRows'
import { useSettings } from '@/components/settings/useSettings'
import { useSaveSettings } from '@/components/settings/use-save-settings'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import {
  INVOICE_TYPE_TOGGLES,
  isInvoiceTypeEnabled,
  type InvoiceTypeToggle,
} from '@/lib/invoices/invoice-type-toggles'

/**
 * Company-level on/off switches for the optional invoice kinds (offert,
 * proforma, återkommande, självfaktura). Each persists its own
 * company_settings column through the standard settings PUT, same as the
 * öresavrundning switch. The flags gate UI visibility only (the Ny faktura
 * menu, the list views, the editor's type picker), never correctness:
 * documents of a hidden kind keep working through the API/MCP, stay listed
 * under Alla and stay reachable by URL.
 */
export function InvoiceTypesSettings() {
  const t = useTranslations('settings_invoice_types')
  const { settings, updateSettings } = useSettings()
  const { canWrite } = useCanWrite()
  const saveSettings = useSaveSettings()
  const [saving, setSaving] = useState<InvoiceTypeToggle | null>(null)
  // A failed save says so under its switch (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()

  async function handleChange(toggle: InvoiceTypeToggle, next: boolean) {
    clearRowFailure()
    setSaving(toggle)
    // The invoice list and editor read the same SWR row, so the patch
    // reaches them without a reload. The Offerter nav row is gated by the
    // server-rendered dashboard layout, so it needs a refresh to follow.
    const saved = await saveSettings(
      { [toggle]: next },
      {
        failedTitle: t('save_failed_title'),
        onFailure: (line) => failRow(toggle, line),
        refreshNav: toggle === 'quotes_enabled',
      },
    )
    if (saved) updateSettings({ [toggle]: next })
    setSaving(null)
  }

  return (
    <SettingsGroup label={t('heading')} help={t('heading_help')}>
      {/* Compact switch rows two abreast, same grid as the PDF show/hide switches. */}
      <div className="grid gap-x-8 md:grid-cols-2">
        {INVOICE_TYPE_TOGGLES.map((toggle) => {
          const id = `invoice-type-${toggle}`
          return (
            <div
              key={toggle}
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b-hairline px-1 py-3"
            >
              <span className="flex min-w-0 items-center gap-2">
                <label htmlFor={id} className="truncate text-sm">
                  {t(`${toggle}_label`)}
                </label>
                <HelpPopover className="shrink-0">{t(`${toggle}_help`)}</HelpPopover>
              </span>
              {/* Saves itself: inside the page's settings form, it never makes that form dirty. */}
              <Switch
                id={id}
                data-saves-itself=""
                checked={isInvoiceTypeEnabled(settings, toggle)}
                onCheckedChange={(next) => void handleChange(toggle, next)}
                disabled={saving === toggle || !canWrite}
              />
              <RowFailure className="basis-full">{failureFor(toggle)}</RowFailure>
            </div>
          )
        })}
      </div>
    </SettingsGroup>
  )
}
