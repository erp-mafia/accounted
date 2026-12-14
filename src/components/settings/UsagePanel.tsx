'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { RequestMorePaymentsDialog } from '@/components/payments/BankPaymentsAllowance'
import { SettingsGroup, SettingsRow, SettingsRowEnd, SettingsRowNote } from '@/components/settings/SettingsRows'
import { UsageLimitDialog } from '@/components/settings/UsageLimitDialog'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { Skeleton } from '@/components/ui/skeleton'
import { useCompany } from '@/contexts/CompanyContext'
import { useFormat } from '@/lib/hooks/use-format'
import { cn, formatCurrency } from '@/lib/utils'
import type { CompanyUsage, CompanyUsageLine } from '@/lib/usage/summary'

/**
 * Settings → Abonnemang → Användning: this month's use of each priced
 * service (GET /api/billing/usage), against what the month includes and the
 * price above it. A service the company has not used and that carries no
 * price is left out. The "Att betala" column and the arrears note show only
 * for a service that is billed: on offer (USAGE_BILLING_KINDS) and open for
 * the company.
 *
 * Below the table, each service on offer has its row: it stops at what is
 * included until an owner or an admin opens the charge there, at the price
 * the row and its dialog state; any other member asks from the same row.
 * The charge then holds month after month.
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
      setUsage(null)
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
                    {line.billed ? formatCurrency(line.amount_ore / 100) : '–'}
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
              onOpened={() => setReloadKey((k) => k + 1)}
            />
          ))}
        </SettingsGroup>
      )}
    </div>
  )
}

/**
 * One service on offer: stopping at what is included, or open at its price
 * since a date. Nobody paying for the company (a trial) stops it at what is
 * included, and the row says so instead: that a subscription is needed, or
 * that more opens once the subscription started during the trial has its
 * first charge. For an owner or an admin the button opens a small dialog
 * that states the price, and its one button opens the charge at once. Any
 * other member is told who opens it, and the button asks (the request is
 * mailed to support). Bank payments have their own dialog and their own
 * rule for who opens (lib/payments/allowance.ts).
 */
function UsageChargeRow({ line, paying, starting, onOpened }: { line: CompanyUsageLine; paying: boolean; starting: boolean; onOpened: () => void }) {
  const t = useTranslations('settings_billing')
  const { role } = useCompany()
  const { canWrite, lockedTitle } = useViewerLock()
  const { formatDateLong } = useFormat()
  const [opening, setOpening] = useState(false)
  const price = formatCurrency((line.unit_price_ore ?? 0) / 100)
  const offered = paying && !line.accepted && role !== null
  // Accepting a price for the company is an owner's or an admin's (the server holds the same rule); bank payments keep their own.
  const opens = line.kind === 'bank_payment' || role === 'owner' || role === 'admin'
  // A kind included once stops at its amount in all, not at what this month has left of it.
  const included = line.included_once ?? line.included ?? 0

  return (
    <SettingsRow label={t(`usage_kind_${line.kind}`)}>
      <SettingsRowNote className="tabular-nums">
        {!paying
          ? starting
            ? t('usage_charge_subscription_starting', { included, price })
            : t('usage_charge_needs_subscription', { included, price })
          : line.accepted && line.accepted_at
            ? t('usage_charge_on', { price, included, date: formatDateLong(line.accepted_at) })
            : opens
              ? t('usage_charge_off', { included, price })
              : t('usage_charge_off_ask', { included, price })}
      </SettingsRowNote>
      {offered && (
        <SettingsRowEnd>
          <Button variant="outline" onClick={() => setOpening(true)} disabled={!canWrite} title={lockedTitle}>
            {opens ? t('usage_charge_open', { included }) : t('usage_charge_ask', { included })}
          </Button>
        </SettingsRowEnd>
      )}
      {opening &&
        (line.kind === 'bank_payment' ? (
          <RequestMorePaymentsDialog included={line.included} offer={{ unitPriceOre: line.unit_price_ore ?? 0 }} onOpenChange={setOpening} onOpened={onOpened} />
        ) : (
          <UsageLimitDialog
            kind={line.kind}
            included={included}
            unitPriceOre={line.unit_price_ore ?? 0}
            reached={false}
            open={opening}
            onOpenChange={setOpening}
            // The panel reads the usage again and the row shows the charge open, with its date: that is the confirmation.
            onOpened={() => {
              setOpening(false)
              onOpened()
            }}
          />
        ))}
    </SettingsRow>
  )
}

type Translate = ReturnType<typeof useTranslations<'settings_billing'>>

function includedCell(line: CompanyUsageLine, t: Translate): string {
  if (line.included_once !== null) return t('usage_included_left', { left: Math.max(0, (line.included ?? 0) - line.used), total: line.included_once })
  if (line.included !== null) return String(line.included)
  return line.unit_price_ore === 0 ? t('usage_all_included') : '–'
}

function priceCell(line: CompanyUsageLine, t: Translate): string {
  if (line.unit_price_ore === null) return '–'
  if (line.unit_price_ore === 0) return t('usage_included')
  const price = formatCurrency(line.unit_price_ore / 100)
  return line.kind === 'peppol_addon' ? t('usage_unit_price_month', { price }) : t('usage_unit_price', { price })
}

/** "oktober" / "October" for 2026-10, in the viewer's language. */
function monthName(period: string, locale: string): string {
  const [year, month] = period.split('-').map(Number)
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'sv-SE', { month: 'long', timeZone: 'UTC' }).format(
    new Date(Date.UTC(year, month - 1, 1)),
  )
}
