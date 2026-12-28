'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useSearchParams, useRouter } from 'next/navigation'
import { TaxSettingsForm } from '@/components/settings/TaxSettingsForm'
import { TaxAssessmentNoticesPanel } from '@/components/settings/TaxAssessmentNoticesPanel'
import { VatRegistrationsPanel } from '@/components/settings/VatRegistrationsPanel'
import { SettingsFormWrapper } from '@/components/settings/SettingsFormWrapper'
import { SettingsLoadError } from '@/components/settings/SettingsLoadError'
import { SettingsLoadingSkeleton } from '@/components/settings/SettingsLoadingSkeleton'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowEnd,
  SettingsSectionHeader,
  SettingsViewerScope,
} from '@/components/settings/SettingsRows'
import { useSettings } from '@/components/settings/useSettings'
import { useCompany } from '@/contexts/CompanyContext'
import { useBranding } from '@/lib/branding/brand-context'
import { plannedLegalFormOfSnapshot } from '@/lib/company-lookup/entity-type-map'
import { registryRegistrationsOf, type RegistryRegistrations } from '@/lib/company/registry-registrations'
import { useAccounts } from '@/lib/reference-data/hooks'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { createClient } from '@/lib/supabase/client'
import type { KuSignalTrigger } from '@/lib/tax/ku-signal'
import type { CompanySettings } from '@/types'

/**
 * The form's yes or no to a question with no assumed answer (whether the
 * förening files an inkomstdeklaration, whether the company applies förenklad
 * vinstmarginalbeskattning): null when not answered.
 */
function answerOf(formData: FormData, field: 'income_return_required' | 'vat_vmb_forenklad'): boolean | null {
  const value = formData.get(field)
  return value === 'true' ? true : value === 'false' ? false : null
}

export function TaxSettingsContent() {
  const { settings, isLoading, updateSettings, refetch } = useSettings()
  const { company } = useCompany()
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const { appName } = useBranding()
  const searchParams = useSearchParams()
  const router = useRouter()

  const hasSkatteverketExtension = ENABLED_EXTENSION_IDS.has('skatteverket')

  // Derived EU-trade signal, read from the declaration's rutor: EU sales
  // (35/38/39) imply a periodisk sammanställning obligation, and EU sales or
  // purchases (20/21/37) an earlier helårsmoms date, which the opt-in flags
  // may not reflect. Suggestion only; the user confirms via the ordinary
  // checkboxes.
  const [euSalesDetected, setEuSalesDetected] = useState(false)
  const [euPurchasesDetected, setEuPurchasesDetected] = useState(false)
  // Same pattern for kontrolluppgifter: utdelning (2898) or interest on an
  // ägarlån (84xx beside 2393/2893) implies a KU obligation on 31 January
  // that AGI never covers. The triggers name the postings, so the line can
  // say what it is about. Suggestion only; the user confirms via the checkbox.
  const [kuTriggers, setKuTriggers] = useState<KuSignalTrigger[]>([])
  // And for ROT/RUT: invoices with deductions mean a begäran om utbetalning
  // must reach Skatteverket by 31 January after the payment year.
  const [rotRutSignalDetected, setRotRutSignalDetected] = useState(false)
  useEffect(() => {
    let cancelled = false
    fetch('/api/settings/eu-trade-signal')
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (cancelled) return
        if (json?.data?.has_eu_sales) setEuSalesDetected(true)
        if (json?.data?.has_eu_purchases) setEuPurchasesDetected(true)
      })
      .catch(() => {
        // Best-effort signal: a failed fetch just hides the suggestion.
      })
    fetch('/api/settings/ku-signal')
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!cancelled && json?.data?.has_ku_signal && Array.isArray(json.data.triggers)) {
          setKuTriggers(json.data.triggers as KuSignalTrigger[])
        }
      })
      .catch(() => {
        // Best-effort signal: a failed fetch just hides the suggestion.
      })
    fetch('/api/settings/rot-rut-signal')
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!cancelled && json?.data?.has_rot_rut) setRotRutSignalDetected(true)
      })
      .catch(() => {
        // Best-effort signal: a failed fetch just hides the suggestion.
      })
    return () => {
      cancelled = true
    }
  }, [])

  // The Företag page shows Bolagsverket's form (companies.tic_snapshot). A
  // handelsbolag or kommanditbolag is set up as another form until Accounted
  // supports it, so this page names the registry's form beside the one the
  // books follow instead of contradicting the Företag page silently (PH 237).
  // The same snapshot names the F-skatt and moms registrations: a yes the
  // saved setting shares shows as a fact with its date, not as a switch.
  const [registryFormLabel, setRegistryFormLabel] = useState<string | null>(null)
  const [registryRegistrations, setRegistryRegistrations] = useState<RegistryRegistrations | null>(null)
  // A VMB account in the kontoplan (an account with the vmb momskod) is what
  // makes the förenklad VMB question apply. Until the chart has loaded, or if
  // it fails to, the question shows only once the company has answered it.
  const { accounts } = useAccounts()
  const vmbAccountsDetected = accounts.some((account) => account.default_vat_treatment === 'vmb')
  useEffect(() => {
    if (!company?.id) return
    const supabase = createClient()
    let cancelled = false
    supabase
      .from('companies')
      .select('tic_snapshot, tic_snapshot_fetched_at')
      .eq('id', company.id)
      .maybeSingle()
      .then(({ data }) => {
        if (cancelled) return
        setRegistryFormLabel(plannedLegalFormOfSnapshot(data?.tic_snapshot)?.label ?? null)
        setRegistryRegistrations(registryRegistrationsOf(data?.tic_snapshot, data?.tic_snapshot_fetched_at as string | null))
      })
    return () => {
      cancelled = true
    }
  }, [company?.id])

  // The Skatteverket connection moved to its own page under Kopplingar
  // (2026-09-24). A connect flow started before the move still returns here
  // with its status param: hand it on so the toast shows where it belongs.
  useEffect(() => {
    if (searchParams.has('skv_connected') || searchParams.has('skv_error')) {
      router.replace(`/settings/skatteverket?${searchParams.toString()}`)
    }
  }, [searchParams, router])

  if (isLoading) return <SettingsLoadingSkeleton />
  if (!settings) return <SettingsLoadError onRetry={refetch} />

  function handleSave(formData: FormData) {
    const vatRegistered = formData.get('vat_registered') === 'true'
    const smallBusinessExemption = !vatRegistered && formData.get('vat_small_business_exemption') === 'true'

    const updates: Record<string, unknown> = {
      f_skatt: formData.get('f_skatt') === 'true',
      vat_registered: vatRegistered,
      // Sent only when it changes: a save never names the column on a
      // database that does not have it yet.
      ...(smallBusinessExemption !== (settings?.vat_small_business_exemption ?? false)
        ? { vat_small_business_exemption: smallBusinessExemption }
        : {}),
      vat_number: vatRegistered ? ((formData.get('vat_number') as string) || null) : null,
      moms_period: vatRegistered ? ((formData.get('moms_period') as string) || null) : null,
      vat_taxable_base_over_40m:
        vatRegistered && formData.get('vat_taxable_base_over_40m') === 'true',
      vat_has_eu_trade: vatRegistered && formData.get('vat_has_eu_trade') === 'true',
      // The filing-method and PS selects are conditionally rendered: when a
      // control is unmounted its FormData key is absent, and defaulting would
      // silently overwrite the saved preference. Fall back to the stored
      // value first, then the default.
      vat_filing_method:
        (formData.get('vat_filing_method') as string) ||
        settings?.vat_filing_method ||
        'electronic',
      periodisk_sammanstallning_enabled:
        vatRegistered && formData.get('periodisk_sammanstallning_enabled') === 'true',
      periodisk_sammanstallning_period:
        (formData.get('periodisk_sammanstallning_period') as string) ||
        settings?.periodisk_sammanstallning_period ||
        'monthly',
      periodisk_sammanstallning_filing_method:
        (formData.get('periodisk_sammanstallning_filing_method') as string) ||
        settings?.periodisk_sammanstallning_filing_method ||
        'electronic',
      tax_contact_name: (formData.get('tax_contact_name') as string) || null,
      tax_contact_phone: (formData.get('tax_contact_phone') as string) || null,
      tax_contact_email: (formData.get('tax_contact_email') as string) || null,
      preliminary_tax_monthly: parseFloat(formData.get('preliminary_tax_monthly') as string) || null,
      preliminary_tax_first_due_date: (formData.get('preliminary_tax_first_due_date') as string) || null,
      // Rendered only for a form that files INK3, and sent only when changed:
      // an absent or unchanged field leaves the stored value (and a save made
      // before the column's migration has run) untouched.
      ...(formData.has('ink3_exempt_through') &&
      ((formData.get('ink3_exempt_through') as string) || null) !== (settings?.ink3_exempt_through ?? null)
        ? { ink3_exempt_through: (formData.get('ink3_exempt_through') as string) || null }
        : {}),
      // The same for the answer whether the förening files an
      // inkomstdeklaration: rendered only for a form whose duty depends on its
      // income, sent only when changed.
      ...(formData.has('income_return_required') &&
      answerOf(formData, 'income_return_required') !== (settings?.income_return_required ?? null)
        ? { income_return_required: answerOf(formData, 'income_return_required') }
        : {}),
      // The answer whether the company applies förenklad
      // vinstmarginalbeskattning: rendered for a company with a VMB account
      // or an answer, sent only when changed.
      ...(formData.has('vat_vmb_forenklad') &&
      answerOf(formData, 'vat_vmb_forenklad') !== (settings?.vat_vmb_forenklad ?? null)
        ? { vat_vmb_forenklad: answerOf(formData, 'vat_vmb_forenklad') }
        : {}),
      // An enskild firma's byråanstånd: rendered only for helårsmoms without
      // EU trade, sent only when changed.
      ...(formData.has('vat_byraanstand') &&
      (formData.get('vat_byraanstand') === 'true') !== (settings?.vat_byraanstand ?? false)
        ? { vat_byraanstand: formData.get('vat_byraanstand') === 'true' }
        : {}),
      kontrolluppgifter_enabled: formData.get('kontrolluppgifter_enabled') === 'true',
      rot_rut_enabled: formData.get('rot_rut_enabled') === 'true',
      // OSS/IOSS/Intrastat presuppose VAT registration; retire them with it.
      oss_enabled: vatRegistered && formData.get('oss_enabled') === 'true',
      ioss_enabled: vatRegistered && formData.get('ioss_enabled') === 'true',
      intrastat_enabled: vatRegistered && formData.get('intrastat_enabled') === 'true',
      punktskatt_enabled: formData.get('punktskatt_enabled') === 'true',
      fyllnadsinbetalning_enabled: formData.get('fyllnadsinbetalning_enabled') === 'true',
    }
    return {
      updates,
      onSuccess: (data: Record<string, unknown>) => {
        updateSettings(data as Partial<CompanySettings>)
      },
    }
  }

  // Sandbox companies don't connect to the real Skatteverket: hide the panel,
  // matching the old Skatteverket tab's visibility gate. Read straight off the
  // already-loaded settings row (no separate query needed).
  const showSkatteverket = hasSkatteverketExtension && !settings.is_sandbox

  return (
    <div>
      <SettingsSectionHeader title={tNav('tax')} intro={tIntro('tax')} />

      {/* The connection itself lives under Kopplingar; pages that send users
          here to (re)connect find the way on from this first row. */}
      {showSkatteverket && (
        <SettingsGroup>
          <SettingsRow label={tNav('skatteverket_row')} help={tIntro('skatteverket', { appName })}>
            <SettingsRowEnd>
              <Button variant="outline" asChild>
                <Link href="/settings/skatteverket">{tNav('manage_connection')}</Link>
              </Button>
            </SettingsRowEnd>
          </SettingsRow>
        </SettingsGroup>
      )}

      <SettingsFormWrapper onSave={handleSave} className={showSkatteverket ? 'space-y-0 pt-6' : 'space-y-0'}>
        <TaxSettingsForm
          settings={settings}
          euSalesDetected={euSalesDetected}
          euPurchasesDetected={euPurchasesDetected}
          kuTriggers={kuTriggers}
          rotRutSignalDetected={rotRutSignalDetected}
          registryFormLabel={registryFormLabel}
          registryRegistrations={registryRegistrations}
          vmbAccountsDetected={vmbAccountsDetected}
        />
      </SettingsFormWrapper>

      <SettingsViewerScope>
        <TaxAssessmentNoticesPanel />
      </SettingsViewerScope>

      <VatRegistrationsPanel />
    </div>
  )
}
