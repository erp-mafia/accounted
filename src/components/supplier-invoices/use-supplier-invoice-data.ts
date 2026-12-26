'use client'

import { useCallback, useMemo, useState } from 'react'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import {
  useAccounts,
  useCompanySettings,
  useFiscalPeriods,
  useSuppliers,
  useVatRegistrations,
} from '@/lib/reference-data/hooks'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { chartCanHoldVatRegistration } from '@/lib/supplier-invoices/editor-registration'
import { deriveSupplierInvoiceDefaults } from './supplier-invoice-defaults'

/**
 * Reference data for the supplier-invoice editor: suppliers, the BAS chart,
 * company settings (entity type, accounting method,
 * dimensions, VAT registration), fiscal periods and the company's VAT
 * registrations in other countries.
 *
 * All of it comes from the session cache (lib/reference-data), seeded by the
 * dashboard layout, so the form renders with its moms controls, period and
 * account picker already resolved on the first paint instead of defaulting
 * (vatRegistered=true, series, period) and flipping once four fetches land.
 * The settings-driven values are derived (deriveSupplierInvoiceDefaults),
 * never copied into state, so a background revalidation cannot get them out
 * of step; the per-invoice öresavrundning toggle is the one local override.
 * It starts unset, independently of the company setting: until the person
 * flips it, the form follows the invoice total they typed (total-first).
 */
export function useSupplierInvoiceData() {
  const company = useCompanyOptional()?.company ?? null
  const { suppliers, isLoading: suppliersLoading } = useSuppliers()
  const { accounts } = useAccounts()
  const { settings } = useCompanySettings()
  const { periods, isLoading: periodsLoading } = useFiscalPeriods()
  const mayBeRegisteredAbroad = useMemo(() => chartCanHoldVatRegistration(accounts), [accounts])
  const {
    registrations,
    error: registrationsError,
    refresh: refreshVatRegistrations,
  } = useVatRegistrations({ enabled: mayBeRegisteredAbroad })
  const vatRegistrations = useMemo(() => registrations.filter((each) => !each.archived), [registrations])

  const defaults = useMemo(
    () => deriveSupplierInvoiceDefaults(settings, company?.entity_type ?? null),
    [settings, company?.entity_type],
  )
  const [oreRoundingOverride, setOreRoundingOverride] = useState<boolean | null>(null)
  const setOreRounding = useCallback((value: boolean) => setOreRoundingOverride(value), [])

  /** After an inline supplier create: refresh the shared list everywhere. */
  const refreshSuppliers = useCallback(() => invalidateReferenceData('ref:suppliers'), [])

  return {
    suppliers,
    refreshSuppliers,
    suppliersLoaded: !suppliersLoading,
    accounts,
    entityType: defaults.entityType,
    accountingMethod: defaults.accountingMethod,
    bookingMoment: defaults.bookingMoment,
    /** The person's öresavrundning choice, null until they flip the switch. */
    oreRoundingChoice: oreRoundingOverride ?? (defaults.oreRounding || null),
    setOreRounding,
    dimensionsEnabled: defaults.dimensionsEnabled,
    vatRegistered: defaults.vatRegistered,
    /** The live VAT registrations in other countries; empty for a company without one. */
    vatRegistrations,
    /** They could not be read, and nothing is cached: unread is not "none". */
    vatRegistrationsUnread: Boolean(registrationsError) && registrations.length === 0,
    refreshVatRegistrations,
    periods,
    periodsLoaded: !periodsLoading,
  }
}
