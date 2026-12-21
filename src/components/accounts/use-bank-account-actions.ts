'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { CashAccount } from '@/types'

/** "Företagskort (1931)" or the bare ledger account when the row has no name. */
export function cashAccountLabel(account: Pick<CashAccount, 'name' | 'ledger_account'>): string {
  const name = account.name?.trim()
  return name ? `${name} (${account.ledger_account})` : account.ledger_account
}

/**
 * What an owner or admin changes on one of the company's bank accounts under
 * Pengar → Konton och saldo, its one home: switch it off or on and make it
 * the primary. The same requests as before the move (PATCH
 * /api/cash-accounts/[id] with enabled, POST /api/cash-accounts/[id]/primary);
 * whether one is allowed is the server's answer, shown as a toast.
 * `onChanged` reads the lists again after a change went through.
 */
export function useBankAccountActions(onChanged: () => unknown) {
  const t = useTranslations('settings_voucher_series')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [savingId, setSavingId] = useState<string | null>(null)

  const failed = (description: string) =>
    toast({ title: t('per_account_save_failed'), description, variant: 'destructive' })

  /**
   * PATCH enabled on/off. Offered only for accounts no bank connection holds
   * (a connection-held one is the AccountPicker's, and the server answers 409
   * for it; the same rule on both sides, isHeldByBank) and never for the
   * primary: the seed migration plants a manual 1930 row on every new
   * company so reconciliation works before any bank is connected, and a
   * company that never connects one, or books its real account on a
   * different ledger slot, needs a way to turn it off.
   */
  const setEnabled = async (account: CashAccount, next: boolean) => {
    setSavingId(account.id)
    try {
      const res = await fetch(`/api/cash-accounts/${account.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        failed(getErrorMessage(json, { context: 'settings', statusCode: res.status, locale: errorLocale }))
        return
      }
      await onChanged()
      toast({
        title: next ? t('per_account_enabled_title') : t('per_account_disabled_title'),
        description: next
          ? t('per_account_enabled_body', { account: cashAccountLabel(account) })
          : t('per_account_disabled_body', { account: cashAccountLabel(account) }),
      })
    } catch (err) {
      failed(getErrorMessage(err, { context: 'settings', locale: errorLocale }))
    } finally {
      setSavingId(null)
    }
  }

  /**
   * POST the make-primary action. The way out for a company whose seeded 1930
   * is primary but unused: make the account it really banks on primary, then
   * turn 1930 off (the server never disables the primary).
   */
  const makePrimary = async (account: CashAccount) => {
    setSavingId(account.id)
    try {
      const res = await fetch(`/api/cash-accounts/${account.id}/primary`, { method: 'POST' })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        failed(getErrorMessage(json, { context: 'settings', statusCode: res.status, locale: errorLocale }))
        return
      }
      await onChanged()
      toast({
        title: t('per_account_primary_changed_title'),
        description: t('per_account_primary_changed_body', { account: cashAccountLabel(account) }),
      })
    } catch (err) {
      failed(getErrorMessage(err, { context: 'settings', locale: errorLocale }))
    } finally {
      setSavingId(null)
    }
  }

  return { savingId, setEnabled, makePrimary }
}
