'use client'

import { useId, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import CustomerCombobox from '@/components/customers/CustomerCombobox'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { useCustomers } from '@/lib/reference-data/hooks'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { normalizeCountryCode } from '@/lib/vat/country-codes'
import { isOtherEuCountry } from '@/lib/vat/eu-countries'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

/**
 * Name the buyer of an EU sale the periodisk sammanställning could not file
 * (UNATTRIBUTED_EU_SALE): a customer in another EU country with a VAT number,
 * the only kind the server accepts (lib/reports/eu-sale-buyer.ts). Saving
 * stores the buyer beside the verifikat and re-runs the report, which then
 * lists the sale under the customer; the toast's undo removes it again.
 */
export function EuSaleBuyerPicker({ journalEntryId, onSaved }: { journalEntryId: string; onSaved: () => void }) {
  const t = useTranslations('reports')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const { customers, isLoading } = useCustomers()
  const [customerId, setCustomerId] = useState('')
  const [saving, setSaving] = useState(false)
  // A buyer that could not be saved says so under the picker (RowFailure).
  const [failure, setFailure] = useState<string | null>(null)
  const inputId = useId()

  const buyers = useMemo(
    () =>
      customers.filter((c) => {
        const country = normalizeCountryCode(c.country)
        return Boolean(c.vat_number?.trim()) && country !== null && isOtherEuCountry(country)
      }),
    [customers],
  )

  if (!canWrite) return null

  // PUT the buyer (null removes it); answers why it failed, null when the server stored it.
  const putBuyer = async (buyerId: string | null): Promise<string | null> => {
    try {
      const res = await fetch(`/api/bookkeeping/journal-entries/${journalEntryId}/eu-sale-buyer`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_id: buyerId }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || json?.error) {
        return getErrorMessage(json, { locale: errorLocale, fallback: t('ps_buyer_error') })
      }
      return null
    } catch {
      // A request that never answered: said where the save was pressed (or in the undo's toast).
      return t('ps_buyer_error')
    }
  }

  const save = async () => {
    if (!customerId) return
    setFailure(null)
    setSaving(true)
    const failed = await putBuyer(customerId)
    setSaving(false)
    if (failed) {
      setFailure(failed)
      return
    }
    setCustomerId('')
    toast({
      title: t('ps_buyer_saved'),
      action: (
        <ToastAction
          altText={t('ps_buyer_undo')}
          // The undo is pressed in the toast, so a failed undo says so in one.
          onClick={() =>
            void putBuyer(null).then((failed) =>
              failed ? toast({ title: t('ps_buyer_error'), description: failed, variant: 'destructive' }) : onSaved(),
            )
          }
        >
          {t('ps_buyer_undo')}
        </ToastAction>
      ),
    })
    onSaved()
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <label htmlFor={inputId} className="sr-only">
        {t('ps_buyer_label')}
      </label>
      <div className="w-full sm:w-72">
        <CustomerCombobox
          id={inputId}
          value={customerId}
          customers={buyers}
          onChange={setCustomerId}
          placeholder={t('ps_buyer_placeholder')}
          loading={isLoading}
          loadingLabel={t('ps_buyer_loading')}
          emptyLabel={t('ps_buyer_empty')}
          disabled={saving}
        />
      </div>
      <Button variant="outline" onClick={() => void save()} disabled={!customerId} loading={saving}>
        {t('ps_buyer_save')}
      </Button>
      <RowFailure className="basis-full">{failure}</RowFailure>
    </div>
  )
}
