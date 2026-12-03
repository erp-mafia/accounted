'use client'

import { useCallback, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { collectionsEntryShown, useCollectionsAvailability } from '@/components/collections/collections-client'
import { InvoiceSettingsForm } from '@/components/settings/InvoiceSettingsForm'
import { InvoiceTypesSettings } from '@/components/settings/InvoiceTypesSettings'
import { InvoicePaymentLinkSettings } from '@/components/settings/InvoicePaymentLinkSettings'
import { InvoicePaymentAccountsSettings } from '@/components/settings/InvoicePaymentAccountsSettings'
import { InvoicePreviewCard } from '@/components/settings/InvoicePreviewCard'
import { NavGateToggle } from '@/components/settings/NavGateToggle'
import { PdfPrintSettings } from '@/components/settings/PdfPrintSettings'
import { SelfBillingSettings, selfBillingSettingsUpdates } from '@/components/settings/SelfBillingSettings'
import { SettingsFormWrapper } from '@/components/settings/SettingsFormWrapper'
import { SettingsLoadError } from '@/components/settings/SettingsLoadError'
import { SettingsLoadingSkeleton } from '@/components/settings/SettingsLoadingSkeleton'
import { SettingsGroup, SettingsRow, SettingsRowEnd, SettingsSectionHeader, SettingsViewerScope } from '@/components/settings/SettingsRows'
import { SwedbankFileIdsSettings, swedbankFileIdUpdates } from '@/components/settings/SwedbankFileIdsSettings'
import { NordeaSignerIdSettings, nordeaSignerIdUpdates } from '@/components/settings/NordeaSignerIdSettings'
import { useCompany } from '@/contexts/CompanyContext'
import { useSettings } from '@/components/settings/useSettings'
import type { CompanySettings } from '@/types'

export function InvoicingSettingsContent() {
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const tCollections = useTranslations('settings_collections')
  const tConnections = useTranslations('settings_connections')
  const { settings, isLoading, updateSettings, refetch } = useSettings()
  const collections = useCollectionsAvailability()
  const [accountsRead, setAccountsRead] = useState(false)
  const onAccountsRead = useCallback(() => setAccountsRead(true), [])
  // Only an owner or admin sees the accounts: for anyone else nothing above
  // the form has a length to wait for.
  const { role } = useCompany()
  const awaitingAccounts = (role === 'owner' || role === 'admin') && !accountsRead

  if (isLoading) return <SettingsLoadingSkeleton />
  if (!settings) return <SettingsLoadError onRetry={refetch} />

  function handleSave(formData: FormData) {
    // Sent only when changed: generate_quote_number moves the stored number
    // with every new quote, and a page opened before that must not set it back.
    const nextQuoteNumber = formData.has('next_quote_number')
      ? parseInt(formData.get('next_quote_number') as string) || 1
      : null
    const updates: Record<string, unknown> = {
      invoice_prefix: (formData.get('invoice_prefix') as string) || null,
      next_invoice_number: parseInt(formData.get('next_invoice_number') as string) || 1,
      ...(nextQuoteNumber !== null && nextQuoteNumber !== settings?.next_quote_number
        ? { next_quote_number: nextQuoteNumber }
        : {}),
      next_arrival_number: parseInt(formData.get('next_arrival_number') as string) || 1,
      invoice_default_days: parseInt(formData.get('invoice_default_days') as string) || 30,
      invoice_default_notes: (formData.get('invoice_default_notes') as string) || null,
      default_our_reference: (formData.get('default_our_reference') as string) || null,
      ...(settings ? swedbankFileIdUpdates(formData, settings) : {}),
      ...(settings ? nordeaSignerIdUpdates(formData, settings) : {}),
      ...selfBillingSettingsUpdates(formData),
    }
    return {
      updates,
      onSuccess: (data: Record<string, unknown>) => {
        updateSettings(data as Partial<CompanySettings>)
      },
    }
  }

  return (
    <div>
      <SettingsSectionHeader
        title={tNav('invoicing')}
        intro={tIntro('invoicing')}
        action={<InvoicePreviewCard settings={settings} />}
      />

      {/* Owner/admin only: the component gates itself on role. */}
      <InvoicePaymentAccountsSettings settings={settings} onUpdate={updateSettings} onRead={onAccountsRead} />

      {/* Shown once the accounts above have their length: they came later and
          pushed every field of the form down while it was being used. */}
      <div className={awaitingAccounts ? 'invisible' : undefined}>
        <SettingsFormWrapper onSave={handleSave}>
          {/* Swedbank's ids and Nordea's Signer ID for payment files, next to
              the bank details above: owner/admin of a company at that bank
              only, saved with this form. */}
          <SwedbankFileIdsSettings settings={settings} />
          <NordeaSignerIdSettings settings={settings} />
          <InvoiceSettingsForm
            settings={settings}
            // Invoice kinds on/off, right after Fakturainställningar: each
            // switch saves itself, independent of the form's Spara. Kundorder
            // sits beside them: its menu row lives under Fakturering, where
            // people look for the switch (crm#1513).
            afterInvoiceSettings={
              <>
                <InvoiceTypesSettings />
                <SettingsGroup>
                  <NavGateToggle setting="sales_orders_enabled" namespace="sales_orders" href="/sales-orders" />
                </SettingsGroup>
              </>
            }
          />
          {/* Självfakturor on the purchase side, saved with this form (crm#1367). */}
          <SelfBillingSettings settings={settings} />
        </SettingsFormWrapper>

        {/* Payment link opt-in: saves individually via toggle switch */}
        <SettingsViewerScope>
          <InvoicePaymentLinkSettings settings={settings} onUpdate={updateSettings} />
        </SettingsViewerScope>

        {/* PDF settings: saves individually via toggle switches */}
        <SettingsViewerScope>
          <PdfPrintSettings settings={settings} onUpdate={updateSettings} />
        </SettingsViewerScope>

        {/* Påminnelser och inkasso lives under Kopplingar; linked here only
            where the installation offers it or a connection exists. */}
        {collectionsEntryShown(collections) ? (
          <SettingsGroup>
            <SettingsRow label={tCollections('title')} help={tConnections('collections_help')}>
              <SettingsRowEnd>
                <Button variant="outline" asChild>
                  <Link href="/settings/collections">{tConnections('open')}</Link>
                </Button>
              </SettingsRowEnd>
            </SettingsRow>
          </SettingsGroup>
        ) : null}
      </div>
    </div>
  )
}
