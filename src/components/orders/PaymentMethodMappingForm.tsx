'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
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
import { DEFAULT_PAYMENT_ACCOUNT, paymentMethodsSeen } from '@/lib/webshop-orders/booking-lines'
import type {
  WebshopOrder,
  WebshopPaymentMethodPolicy,
  WebshopPlatform,
  WebshopStoreSettings,
} from '@/types'

interface PaymentMethodMappingFormProps {
  platform: WebshopPlatform
  storeScope: string
  /**
   * Payment methods observed on this store's orders. Omitted: derived from a
   * sample of the store's synced orders.
   */
  methods?: Array<{ method: string; title: string | null }>
}

type DraftPolicy =
  | { mode: 'book'; account: string; voucher_series?: string | null }
  | { mode: 'invoice' }

/** The series select's value for "no series of its own". */
const COMPANY_SERIES = '__company__'

/**
 * Per-store payment-method -> account mapping (prefill only; never books).
 * Fönster language: flat hairline rows, save appears only when dirty.
 * "Faktureras" marks a method as invoice-flow: the booking dialog then nudges
 * toward Skapa faktura for those orders. A method booked to an account may
 * also name its verifikationsserie: Bokför and a kontantfaktura made from
 * its orders are then numbered there instead of in the company's series.
 */
export function PaymentMethodMappingForm({
  platform,
  storeScope,
  methods,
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
  const [draft, setDraft] = useState<Record<string, DraftPolicy>>({})
  const [loading, setLoading] = useState(true)
  // A failed read of the stored mapping is not "nothing mapped": no rows and
  // no save until a read succeeds, so a save never overwrites what is stored.
  const [loadFailed, setLoadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [derivedMethods, setDerivedMethods] = useState<
    Array<{ method: string; title: string | null }>
  >([])

  useEffect(() => {
    if (methods !== undefined) return
    let cancelled = false
    fetch(
      `/api/webshop-orders?platform=${platform}&store_scope=${encodeURIComponent(storeScope)}&limit=200`,
    )
      .then((r) => (r.ok ? r.json() : { data: [] }))
      .then((json: { data: WebshopOrder[] }) => {
        if (cancelled) return
        setDerivedMethods(paymentMethodsSeen(json.data ?? []))
      })
      .catch(() => undefined) // no methods seen: the form lists none, so nothing is saved over
    return () => {
      cancelled = true
    }
  }, [methods, platform, storeScope])

  useEffect(() => {
    let cancelled = false
    fetch(
      `/api/webshop-orders/settings?platform=${platform}&store_scope=${encodeURIComponent(storeScope)}`,
    )
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`mapping read failed: ${r.status}`))))
      .then((json: { data: WebshopStoreSettings[] }) => {
        if (cancelled) return
        const map = json.data[0]?.payment_method_account_map ?? {}
        setSaved(map)
        setDraft(map as Record<string, DraftPolicy>)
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
  }, [platform, storeScope])

  // Methods seen on orders plus any mapped-but-no-longer-seen leftovers.
  const rows = useMemo(() => {
    const source = methods ?? derivedMethods
    const known = new Map(source.map((m) => [m.method, m.title]))
    for (const method of Object.keys(saved)) {
      if (!known.has(method)) known.set(method, null)
    }
    return Array.from(known.entries()).map(([method, title]) => ({ method, title }))
  }, [methods, derivedMethods, saved])

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved])

  const setMode = (method: string, mode: 'book' | 'invoice') => {
    setDraft((prev) => {
      const current = prev[method]
      if (mode === 'invoice') return { ...prev, [method]: { mode: 'invoice' } }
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
    setSaving(true)
    try {
      const res = await fetch('/api/webshop-orders/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform,
          store_scope: storeScope,
          payment_method_account_map: draft,
        }),
      })
      if (!res.ok) throw new Error(`save failed: ${res.status}`)
      const json = (await res.json()) as { data: WebshopStoreSettings }
      setSaved(json.data.payment_method_account_map)
      setDraft(json.data.payment_method_account_map as Record<string, DraftPolicy>)
      toast({ title: t('mapping_saved') })
    } catch {
      toast({ title: t('mapping_save_failed'), variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }

  if (loading || rows.length === 0) return null

  if (loadFailed) {
    return (
      <SettingsGroup label={t('mapping_title')}>
        <p className="px-1 py-3 text-sm text-destructive" role="alert">{t('mapping_load_failed')}</p>
      </SettingsGroup>
    )
  }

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
            <SettingsRowEnd>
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
                    setMode(method, e.target.value as 'book' | 'invoice')
                  }
                }}
                className="rounded-md border border-border bg-transparent px-3 py-[5px] text-[13px]"
                aria-label={t('mapping_mode_aria', { method: title || method })}
              >
                <option value="unmapped">{t('mapping_mode_unmapped')}</option>
                <option value="book">{t('mapping_mode_book')}</option>
                <option value="invoice">{t('mapping_mode_invoice')}</option>
              </select>
              {policy?.mode === 'book' && (
                <SettingsInput
                  value={account}
                  onChange={(e) => setAccount(method, e.target.value.trim())}
                  inputMode="numeric"
                  maxLength={4}
                  className="w-20 text-right tabular-nums"
                  aria-label={t('mapping_account_aria', { method: title || method })}
                />
              )}
              {policy?.mode === 'book' && (
                <select
                  value={policy.voucher_series ?? COMPANY_SERIES}
                  onChange={(e) => setSeries(method, e.target.value === COMPANY_SERIES ? null : e.target.value)}
                  className="rounded-md border border-border bg-transparent px-3 py-[5px] text-[13px]"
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
      <div className="flex items-center justify-between px-1 pt-3">
        <SettingsRowNote>{t('mapping_note')}</SettingsRowNote>
        {dirty && (
          <Button onClick={save} disabled={!canWrite || saving || invalid} title={lockedTitle}>
            {saving ? t('mapping_saving') : t('mapping_save')}
          </Button>
        )}
      </div>
    </SettingsGroup>
  )
}
