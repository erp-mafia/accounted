'use client'

import { useEffect, useId, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { RequestMorePaymentsDialog } from '@/components/payments/BankPaymentsAllowance'
import { SettingsGroup, SettingsRow, SettingsRowEnd, SettingsRowNote } from '@/components/settings/SettingsRows'
import { UsageLimitDialog } from '@/components/settings/UsageLimitDialog'
import { useDecidesUsageCharge } from '@/components/settings/use-decides-usage-charge'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatCurrency, formatRowAmount, intlDateLocale } from '@/lib/utils'
import type { CompanyUsage, CompanyUsageLine } from '@/lib/usage/summary'

/**
 * Settings → Abonnemang → Användning: this month's use of each priced
 * service (GET /api/billing/usage), against what the month includes and the
 * price above it. A service the company has not used and that carries no
 * price is left out. The "Att betala" column and the arrears note show only
 * for a service that is billed: on offer (USAGE_BILLING_KINDS) and open for
 * the company.
 *
 * Below the table, each service on offer has its row with a switch: off, it
 * stops at what is included; on, what goes above costs the price the row
 * states. Turning it on asks first (UsageLimitDialog), turning it off does
 * not. Somebody who does not decide about it asks from the same row.
 */
export function UsagePanel() {
  const t = useTranslations('settings_billing')
  const locale = useLocale()
  const [usage, setUsage] = useState<CompanyUsage | null>(null)
  const [failed, setFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let active = true
    async function load() {
      setFailed(false)
      try {
        const res = await fetch('/api/billing/usage')
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const body = (await res.json()) as { data?: CompanyUsage }
        if (!active) return
        if (!body.data || !Array.isArray(body.data.lines)) throw new Error('Malformed response')
        setUsage(body.data)
      } catch {
        if (active) setFailed(true)
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [reloadKey])

  if (failed) {
    return (
      <AttnLine action={{ label: t('load_retry'), onClick: () => setReloadKey((k) => k + 1) }}>{t('usage_load_failed')}</AttnLine>
    )
  }
  if (usage === null) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
    )
  }

  const month = monthName(usage.period, locale)
  // The Peppol add-on shows only while it is on, and is ordered on the
  // Peppol page, not asked for here.
  const lines = usage.lines.filter((line) => (line.kind === 'peppol_addon' ? line.used > 0 : line.used > 0 || (line.unit_price_ore ?? 0) > 0))
  const anyBilled = lines.some((line) => line.billed)
  const offered = usage.lines.filter((line) => line.offered && line.kind !== 'peppol_addon')

  if (lines.length === 0) return <p className="text-[13px] text-muted-foreground">{t('usage_empty', { month })}</p>

  return (
    <div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-[13px]">
          <caption className="pb-2 text-left text-[13px] text-muted-foreground">{t('usage_caption', { month })}</caption>
          <thead>
            <tr>
              <th className={TH_CLASS}>{t('usage_col_service')}</th>
              <th className={cn(TH_CLASS, 'text-right')}>{t('usage_col_used')}</th>
              <th className={cn(TH_CLASS, 'text-right')}>{t('usage_col_included')}</th>
              <th className={cn(TH_CLASS, 'text-right')}>{t('usage_col_price')}</th>
              {anyBilled && <th className={cn(TH_CLASS, 'text-right')}>{t('usage_col_amount')}</th>}
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {lines.map((line) => (
              <tr key={line.kind} className="transition-colors duration-150 hover:bg-secondary/35">
                <td className={TD_CLASS}>{t(`usage_kind_${line.kind}`)}</td>
                <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>{line.used}</td>
                <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>{includedCell(line, t)}</td>
                <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>{priceCell(line, t)}</td>
                {anyBilled && (
                  <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
                    {line.billed ? formatRowAmount(line.amount_ore / 100) : '-'}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {anyBilled && <p className="mt-3 text-[13px] text-muted-foreground">{t('usage_billed_note')}</p>}
      {offered.length > 0 && (
        <SettingsGroup className="mt-6" label={t('usage_charges_label')} help={t('usage_charges_help')}>
          {offered.map((line) => (
            <UsageChargeRow
              key={line.kind}
              line={line}
              paying={usage.paying}
              starting={usage.subscription_starting === true}
              byraName={usage.byra_name}
              onChanged={() => setReloadKey((k) => k + 1)}
            />
          ))}
        </SettingsGroup>
      )}
    </div>
  )
}

/**
 * One service on offer: what is included, the price above it, and the switch
 * for somebody who decides about it (useDecidesUsageCharge); anyone else
 * asks them. Nobody paying for the company (a trial) stops it at what is
 * included, and the row says what it takes instead. Bank payments have their
 * own dialog (lib/payments/allowance.ts).
 */
function UsageChargeRow({
  line,
  paying,
  starting,
  byraName,
  onChanged,
}: {
  line: CompanyUsageLine
  paying: boolean
  starting: boolean
  byraName: string | null
  onChanged: () => void
}) {
  const t = useTranslations('settings_billing')
  const locale = useLocale() as ErrorLocale
  const { canWrite, lockedTitle } = useViewerLock()
  const { decides, decidesBankPayments } = useDecidesUsageCharge(byraName)
  const [opening, setOpening] = useState(false)
  const [closing, setClosing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const id = useId()
  const price = formatCurrency((line.unit_price_ore ?? 0) / 100)
  const mayDecide = line.kind === 'bank_payment' ? decidesBankPayments : decides
  // A kind included once stops at its amount in all, not at what this month has left of it.
  const included = line.included_once ?? line.included ?? 0
  const note = t('usage_charge_price', { included, price, monthly: line.included_once === null ? 'yes' : 'no' })

  async function turnOff() {
    setClosing(true)
    setError(null)
    try {
      const res = await fetch(`/api/billing/usage/charges?kind=${line.kind}`, { method: 'DELETE' })
      if (res.ok) onChanged()
      else setError(getErrorMessage(await res.json().catch(() => null), { locale, fallback: t('usage_charge_off_failed') }))
    } catch {
      setError(t('usage_charge_off_failed'))
    } finally {
      setClosing(false)
    }
  }

  return (
    <SettingsRow label={t(`usage_kind_${line.kind}`)} htmlFor={paying && mayDecide ? id : undefined}>
      <SettingsRowNote className="tabular-nums">
        {note}
        {!paying && ` ${t(starting ? 'usage_charge_subscription_starting' : 'usage_charge_needs_subscription')}`}
      </SettingsRowNote>
      {paying && mayDecide && (
        <Switch
          id={id}
          checked={line.accepted}
          onCheckedChange={(next) => (next ? setOpening(true) : void turnOff())}
          disabled={!canWrite || closing || (line.accepted && !line.closable)}
          title={lockedTitle}
        />
      )}
      {paying && !mayDecide && (
        <SettingsRowEnd>
          {line.accepted ? (
            <span className="text-muted-foreground">{t('usage_charge_is_on')}</span>
          ) : (
            <Button variant="outline" onClick={() => setOpening(true)} disabled={!canWrite} title={lockedTitle}>
              {t('usage_charge_ask')}
            </Button>
          )}
        </SettingsRowEnd>
      )}
      {error && <AttnLine className="basis-full">{error}</AttnLine>}
      {opening &&
        (line.kind === 'bank_payment' ? (
          <RequestMorePaymentsDialog
            included={line.included}
            offer={{ unitPriceOre: line.unit_price_ore ?? 0, byraName }}
            onOpenChange={setOpening}
            onOpened={onChanged}
          />
        ) : (
          <UsageLimitDialog
            kind={line.kind}
            included={included}
            unitPriceOre={line.unit_price_ore ?? 0}
            byraName={byraName}
            reached={false}
            open={opening}
            onOpenChange={setOpening}
            onOpened={onChanged}
          />
        ))}
    </SettingsRow>
  )
}

type Translate = ReturnType<typeof useTranslations<'settings_billing'>>

function includedCell(line: CompanyUsageLine, t: Translate): string {
  if (line.included_once !== null) return t('usage_included_left', { left: Math.max(0, (line.included ?? 0) - line.used), total: line.included_once })
  if (line.included !== null) return String(line.included)
  return line.unit_price_ore === 0 ? t('usage_all_included') : '-'
}

function priceCell(line: CompanyUsageLine, t: Translate): string {
  if (line.unit_price_ore === null) return '-'
  if (line.unit_price_ore === 0) return t('usage_included')
  const price = formatCurrency(line.unit_price_ore / 100)
  return line.kind === 'peppol_addon' ? t('usage_unit_price_month', { price }) : t('usage_unit_price', { price })
}

/** "oktober" / "October" for 2026-10, in the viewer's language. */
function monthName(period: string, locale: string): string {
  const [year, month] = period.split('-').map(Number)
  return new Intl.DateTimeFormat(intlDateLocale(locale), { month: 'long', timeZone: 'UTC' }).format(
    new Date(Date.UTC(year, month - 1, 1)),
  )
}
