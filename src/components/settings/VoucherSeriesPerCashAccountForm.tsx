'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { SettingsGroup, SettingsRow, SettingsRowEnd, SettingsRowNote, SettingsSelect } from '@/components/settings/SettingsRows'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { buildVoucherSeriesOptions } from '@/lib/bookkeeping/voucher-series-resolver'
import { BANK_ACCOUNTS_HOME_HREF } from '@/lib/cash-accounts/home'
import type { CashAccount, CompanySettings } from '@/types'
import { SettingsListSkeleton } from '@/components/settings/SettingsLoadingSkeleton'

// Sentinel for "no override" in the <select>: an empty option value renders
// as the placeholder in some browsers, so use an explicit token instead.
const FOLLOW_DEFAULT = '__default__'

interface Props {
  /** Company settings, for the letters the company has already configured and named. */
  settings: Pick<
    CompanySettings,
    'default_voucher_series' | 'default_voucher_series_per_source_type' | 'voucher_series_labels'
  >
}

/** "Företagskort (1931)" or the bare ledger account when the row has no name. */
function accountLabel(account: CashAccount): string {
  const name = account.name?.trim()
  return name ? `${name} (${account.ledger_account})` : account.ledger_account
}

/**
 * Verifikationsserie per bankkonto. A company that runs several bank accounts
 * (main bank on A, a company-card account on M) can route each account's
 * bookings into its own series. Blank = follow "Verifikationsserier per typ".
 * Saves per row on change, no separate save button: each row is one field on
 * one account, and the bank-transaction booking dialog reads it live. The
 * accounts themselves (name, primary, on/off, removal) change under Pengar →
 * Konton och saldo, their one home: this group shows the primary as a value
 * and links there.
 *
 * The picker is the same list as the manual verifikat form: the Swedish
 * presets, then every other letter A-Z (buildVoucherSeriesOptions). Each
 * letter numbers on its own, and the systemdokumentation lists every series
 * in use (BFNAR 2013:2 p. 9.2-9.15), so a letter outside the presets is
 * documented too.
 */
export function VoucherSeriesPerCashAccountForm({ settings }: Props) {
  const t = useTranslations('settings_voucher_series')
  const tAccounts = useTranslations('accounts_v2')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { cashAccounts, isLoading, refresh } = useCashAccounts({ enabledOnly: true })
  const [savingId, setSavingId] = useState<string | null>(null)
  // A save that failed says so under its account (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()

  // Presets first, then every other letter A-Z. Names come from the
  // company's own voucher_series_labels, presets as fallback.
  const seriesOptions = useMemo(
    () => buildVoucherSeriesOptions(settings.voucher_series_labels),
    [settings.voucher_series_labels],
  )

  /** PATCH one account's override, then refresh the shared cash-account cache. */
  const handleChange = async (account: CashAccount, value: string) => {
    const next = value === FOLLOW_DEFAULT ? null : value
    if ((account.voucher_series ?? null) === next) return
    clearRowFailure()
    setSavingId(account.id)
    try {
      const res = await fetch(`/api/cash-accounts/${account.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voucher_series: next }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        failRow(
          account.id,
          `${t('per_account_save_failed')}: ${getErrorMessage(json, { context: 'settings', statusCode: res.status, locale: errorLocale })}`,
        )
        return
      }
      await refresh()
      toast({
        title: t('per_account_saved_title'),
        description: next
          ? t('per_account_saved_set', { account: accountLabel(account), series: next })
          : t('per_account_saved_cleared', { account: accountLabel(account) }),
      })
    } catch (err) {
      failRow(account.id, `${t('per_account_save_failed')}: ${getErrorMessage(err, { context: 'settings', locale: errorLocale })}`)
    } finally {
      setSavingId(null)
    }
  }

  return (
    <SettingsGroup label={t('per_account_heading')} help={t('per_account_help')}>
      {isLoading ? (
        <div role="status" aria-label={t('per_account_loading')}>
          <SettingsListSkeleton lineClassName="h-8" />
        </div>
      ) : cashAccounts.length === 0 ? (
        <p className="px-1 py-3 text-sm text-muted-foreground">{t('per_account_empty')}</p>
      ) : (
        cashAccounts.map((account) => (
          <SettingsRow
            key={account.id}
            label={accountLabel(account)}
            htmlFor={`series-cash-account-${account.id}`}
          >
            <SettingsSelect
              id={`series-cash-account-${account.id}`}
              value={account.voucher_series ?? FOLLOW_DEFAULT}
              onChange={(e) => void handleChange(account, e.target.value)}
              disabled={savingId === account.id}
              className="font-mono"
            >
              <option value={FOLLOW_DEFAULT}>{t('per_account_follow_default')}</option>
              {seriesOptions.map((option) => (
                <option key={option.letter} value={option.letter}>
                  {option.label ? `${option.letter}  ${option.label}` : option.letter}
                </option>
              ))}
            </SettingsSelect>
            {/* The primary is a property of the account, shown here and changed in its home. */}
            {account.is_primary && (
              <SettingsRowEnd>
                <SettingsRowNote>{t('per_account_primary_label')}</SettingsRowNote>
              </SettingsRowEnd>
            )}
            <RowFailure className="basis-full">{failureFor(account.id)}</RowFailure>
          </SettingsRow>
        ))
      )}
      <div className="flex justify-end px-1 py-3">
        <Link href={BANK_ACCOUNTS_HOME_HREF} className={QUIET_LINK_CLASS}>
          {tAccounts('manage_link')}
        </Link>
      </div>
    </SettingsGroup>
  )
}
