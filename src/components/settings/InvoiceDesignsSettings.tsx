'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { PlusIcon } from '@/components/icons'
import { InvoiceDesignDialog } from '@/components/settings/InvoiceDesignDialog'
import { InvoicePreviewCard } from '@/components/settings/InvoicePreviewCard'
import { SettingsGroup, SettingsRow, SettingsRowEnd } from '@/components/settings/SettingsRows'
import { Button } from '@/components/ui/button'
import { LoadError } from '@/components/ui/empty-state'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { useInvoiceDesigns } from '@/lib/reference-data/hooks'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import type { CompanySettings, InvoiceDesign } from '@/types'

/**
 * The company's further invoice looks, under Inställningar, Fakturor: one row
 * per design, opened in a dialog. The standard look is the settings above
 * (PdfPrintSettings) and has no row.
 */
export function InvoiceDesignsSettings({ settings }: { settings: CompanySettings }) {
  const t = useTranslations('invoice_designs')
  const { canWrite, lockedTitle } = useViewerLock()
  const { designs, isLoading, error, refresh } = useInvoiceDesigns()
  /** The design in the dialog, or 'new'. */
  const [open, setOpen] = useState<InvoiceDesign | 'new' | null>(null)

  return (
    <SettingsGroup label={t('title')} help={t('help')}>
      {error ? <LoadError title={t('load_failed')} onRetry={() => void refresh()} className="pt-4" /> : null}
      {!(error && designs.length === 0) && (
        <>
          {designs.map((design) => (
            <SettingsRow key={design.id} label={design.name}>
              <SettingsRowEnd>
                {design.archived_at !== null && <span className="text-xs text-muted-foreground">{t('archived')}</span>}
                <InvoicePreviewCard settings={settings} design={design} />
                <Button variant="outline" size="toolbar" onClick={() => setOpen(design)}>
                  {t('edit')}
                </Button>
              </SettingsRowEnd>
            </SettingsRow>
          ))}
          <div className="px-1 pt-3">
            <Button variant="outline" onClick={() => setOpen('new')} disabled={!canWrite || isLoading} title={lockedTitle}>
              <PlusIcon className="h-4 w-4" />
              {t('add')}
            </Button>
          </div>
        </>
      )}
      {open !== null && (
        <InvoiceDesignDialog
          design={open === 'new' ? null : open}
          settings={settings}
          onClose={() => setOpen(null)}
          onSaved={() => void invalidateReferenceData(['ref:invoice-designs'])}
        />
      )}
    </SettingsGroup>
  )
}
