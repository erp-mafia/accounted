'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { LoadError } from '@/components/ui/empty-state'
import { RowFailure } from '@/components/ui/row-failure'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
  SettingsInput,
} from '@/components/settings/SettingsRows'
import { useCompanySettings } from '@/components/settings/useSettings'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'
import { buildVoucherSeriesOptions } from '@/lib/bookkeeping/voucher-series-resolver'
import { DEFAULT_PAYMENT_ACCOUNT } from '@/lib/webshop-orders/booking-lines'
import { savePaymentMethodMap, withChangedMethods } from '@/lib/webshop-orders/payment-method-map'
import { FIELD_CLASS, FIELD_LINE_CLASS } from '@/components/ui/field-classes'
import { cn } from '@/lib/utils'
import type {
  WebshopPaymentMethodPolicy,
  WebshopPlatform,
  WebshopStoreSettings,
} from '@/types'

interface PaymentMethodMappingFormProps {
  platform: WebshopPlatform
  storeScope: string
}

interface StorePaymentMethod {
  method: string
  title: string | null
}

/** The series select's value for "no series of its own". */
const COMPANY_SERIES = '__company__'

/**
 * Per-store payment-method -> account mapping (prefill only; never books).
 * Fönster language: flat hairline rows, save appears only when dirty.
 * "Faktureras" marks a method as invoice-flow: the booking dialog then nudges
 * toward Skapa faktura for those orders. A method booked to an account may
 * also name its verifikationsserie: Bokför and a kontantfaktura made from
 * its orders are then numbered there instead of in the company's series.
 * "Bokförs inte här" is for orders booked some other way (a till's daily Z
 * report): saving it moves the method's open orders to Dolda, and new ones
 * land there.
 */
export function PaymentMethodMappingForm({
  platform,
  storeScope,
}: PaymentMethodMappingFormProps) {
  const t = useTranslations('webshop_orders')
  const { canWrite, lockedTitle } = useViewerLock()
  const { toast } = useToast()
  const { settings: companySettings } = useCompanySettings()
  // The same list as every series picker: presets first, then A-Z, under
  // the company's own names.
  const seriesOptions = useMemo(
    () => buildVoucherSeriesOptions(companySettings?.voucher_series_labels),
    [companySettings?.voucher_series_labels],
  )
  const [saved, setSaved] = useState<Record<string, WebshopPaymentMethodPolicy>>({})
  const [draft, setDraft] = useState<Record<string, WebshopPaymentMethodPolicy>>({})
  const [loading, setLoading] = useState(true)
  // A failed read of the stored mapping is not "nothing mapped": no rows and
  // no save until a read succeeds, so a save never overwrites what is stored.
  const [loadFailed, setLoadFailed] = useState(false)
  // Bumped by Försök igen: the read runs again.
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  // A save that failed says so under the control (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)
  // Every payment method the store's orders carry, hidden orders included.
  const [methods, setMethods] = useState<StorePaymentMethod[]>([])

  useEffect(() => {
    let cancelled = false
    fetch(
      `/api/webshop-orders/settings?platform=${platform}&store_scope=${encodeURIComponent(storeScope)}&include=payment_methods`,
    )
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`mapping read failed: ${r.status}`))))
      .then((json: { data: WebshopStoreSettings[]; payment_methods: StorePaymentMethod[] }) => {
        if (cancelled) return
        const map = json.data[0]?.payment_method_account_map ?? {}
        setMethods(json.payment_methods)
        setSaved(map)
        setDraft(map)
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [platform, storeScope, loadAttempt])

  // Methods seen on orders plus any mapped-but-no-longer-seen leftovers.
  const rows = useMemo(() => {
    const known = new Map(methods.map((m) => [m.method, m.title]))
    for (const method of Object.keys(saved)) {
      if (!known.has(method)) known.set(method, null)
    }
    return Array.from(known.entries()).map(([method, title]) => ({ method, title }))
  }, [methods, saved])

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved])

  const setMode = (method: string, mode: WebshopPaymentMethodPolicy['mode']) => {
    setDraft((prev) => {
      const current = prev[method]
      if (mode !== 'book') return { ...prev, [method]: { mode } }
      return {
        ...prev,
        [method]: {
          mode: 'book',
          // Same constant the booking prefill falls back to: a hardcoded
          // number here would silently drift from it (it just did).
          account: current?.mode === 'book' ? current.account : DEFAULT_PAYMENT_ACCOUNT,
          ...(current?.mode === 'book' && current.voucher_series ? { voucher_series: current.voucher_series } : {}),
        },
      }
    })
  }

  const setAccount = (method: string, account: string) => {
    setDraft((prev) => {
      const current = prev[method]
      const series = current?.mode === 'book' ? current.voucher_series : null
      return { ...prev, [method]: { mode: 'book', account, ...(series ? { voucher_series: series } : {}) } }
    })
  }

  const setSeries = (method: string, series: string | null) => {
    setDraft((prev) => {
      const current = prev[method]
      if (current?.mode !== 'book') return prev
      return {
        ...prev,
        [method]: { mode: 'book', account: current.account, ...(series ? { voucher_series: series } : {}) },
      }
    })
  }

  const invalid = Object.values(draft).some(
    (p) => p.mode === 'book' && !ACCOUNT_NUMBER_RE.test(p.account),
  )

  async function save() {
    setFailure(null)
    setSaving(true)
    try {
      const stored = await savePaymentMethodMap({ platform, store_scope: storeScope }, (map) =>
        withChangedMethods(map, saved, draft),
      )
      if (stored) {
        setSaved(stored.payment_method_account_map)
        setDraft(stored.payment_method_account_map)
      }
      toast({ title: t('mapping_saved') })
    } catch {
      setFailure(t('mapping_save_failed'))
    } finally {
      setSaving(false)
    }
  }

  if (loading) return null

  if (loadFailed) {
    return (
      <SettingsGroup label={t('mapping_title')}>
        <LoadError
          title={t('mapping_load_failed')}
          onRetry={() => {
            setLoadFailed(false)
            setLoading(true)
            setLoadAttempt((n) => n + 1)
          }}
        />
      </SettingsGroup>
    )
  }

  // A store with no orders yet has no payment methods to set.
  if (rows.length === 0) return null

  return (
    <SettingsGroup label={t('mapping_title')}>
      <p className="px-1 pb-1 text-xs leading-relaxed text-muted-foreground">
        {t('mapping_intro')}
      </p>
      {rows.map(({ method, title }) => {
        const policy = draft[method]
        const mode = policy?.mode ?? 'book'
        const account = policy?.mode === 'book' ? policy.account : ''
        return (
          <SettingsRow key={method} label={<span data-ph-mask="">{title || method}</span>}>
            {/* Account and series beside the choice: wider than a phone, and than the control column. */}
            <SettingsRowEnd className="shrink flex-wrap justify-end">
              <select
                value={policy ? mode : 'unmapped'}
                onChange={(e) => {
                  if (e.target.value === 'unmapped') {
                    setDraft((prev) => {
                      const next = { ...prev }
                      delete next[method]
                      return next
                    })
                  } else {
                    setMode(method, e.target.value as WebshopPaymentMethodPolicy['mode'])
                  }
                }}
                className={cn(FIELD_CLASS, FIELD_LINE_CLASS, 'w-auto')}
                aria-label={t('mapping_mode_aria', { method: title || method })}
              >
                <option value="unmapped">{t('mapping_mode_unmapped')}</option>
                <option value="book">{t('mapping_mode_book')}</option>
                <option value="invoice">{t('mapping_mode_invoice')}</option>
                <option value="not_booked">{t('mapping_mode_not_booked')}</option>
              </select>
              {policy?.mode === 'book' && (
                <SettingsInput
                  value={account}
                  onChange={(e) => setAccount(method, e.target.value.trim())}
                  inputMode="numeric"
                  maxLength={4}
                  className="w-20 flex-none text-right tabular-nums"
                  aria-label={t('mapping_account_aria', { method: title || method })}
                />
              )}
              {policy?.mode === 'book' && (
                <select
                  value={policy.voucher_series ?? COMPANY_SERIES}
                  onChange={(e) => setSeries(method, e.target.value === COMPANY_SERIES ? null : e.target.value)}
                  className={cn(FIELD_CLASS, FIELD_LINE_CLASS, 'w-auto')}
                  aria-label={t('mapping_series_aria', { method: title || method })}
                >
                  <option value={COMPANY_SERIES}>{t('mapping_series_company')}</option>
                  {seriesOptions.map((o) => (
                    <option key={o.letter} value={o.letter}>
                      {t('mapping_series_option', { letter: o.letter, label: o.label }).trim()}
                    </option>
                  ))}
                </select>
              )}
            </SettingsRowEnd>
          </SettingsRow>
        )
      })}
      {Object.values(draft).some((p) => p.mode === 'not_booked') && (
        <p className="px-1 pt-3 text-xs leading-relaxed text-muted-foreground">{t('mapping_not_booked_note')}</p>
      )}
      <div className="flex items-center justify-between px-1 pt-3">
        <SettingsRowNote>{t('mapping_note')}</SettingsRowNote>
        {dirty && (
          <Button loading={saving} onClick={save} disabled={!canWrite || saving || invalid} title={lockedTitle}>
            {saving ? t('mapping_saving') : t('mapping_save')}
          </Button>
        )}
      </div>
      <RowFailure className="px-1 pt-1 text-right">{failure}</RowFailure>
    </SettingsGroup>
  )
}
