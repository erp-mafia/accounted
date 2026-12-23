'use client'

import { useLocale, useTranslations } from 'next-intl'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { notifyBankSyncUpdated } from '@/lib/transactions/bank-sync-signal'
import { OpenPaymentsClientError, switchOpenPaymentsAccount } from './open-payments-client'

/** One bank account to switch on or off. */
export interface AccountSwitchAsk {
  connectionId: string
  uid: string
  /** What the rows call the account ("Plusgirokonto ••4308"). */
  label: string
  /** What the switch was moved to. */
  enabled: boolean
  /** The first day the next read asks the bank for; null when the account is switched off. */
  fetchedFrom: string | null
  /** The account is marked to be printed on customer invoices. */
  onInvoices: boolean
}

/**
 * The confirmation before one account of a connection is switched on or off
 * (design convention 10: confirm up front). Off: nothing new is fetched,
 * everything already fetched stays, and an account marked for invoices is
 * still printed as a currency's default (the printed details are mirrored
 * from it whether it is on or off) but stops an invoice that names it. On: from which day the bank is read, because an account that
 * was off for longer than that is missing the days in between.
 */
export function BankAccountSwitchDialog({ ask, onClose }: { ask: AccountSwitchAsk | null; onClose: () => void }) {
  const t = useTranslations('bank_account_switch')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { formatDateLong } = useFormat()
  if (!ask) return null

  async function save(asked: AccountSwitchAsk) {
    try {
      await switchOpenPaymentsAccount(asked.connectionId, asked.uid, asked.enabled)
    } catch (error) {
      return getErrorMessage(error instanceof OpenPaymentsClientError ? error.body : null, { locale })
    }
    void invalidateReferenceData('ref:cash-accounts')
    notifyBankSyncUpdated()
    toast({ title: asked.enabled ? t('on_done') : t('off_done') })
  }

  const description = ask.fetchedFrom
    ? t('on_body', { date: formatDateLong(ask.fetchedFrom) })
    : [t('off_body'), ask.onInvoices ? t('off_invoices') : null].filter(Boolean).join('\n\n')

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t(ask.enabled ? 'on_title' : 'off_title', { account: ask.label })}
      description={description}
      confirmLabel={t(ask.enabled ? 'on_action' : 'off_action')}
      onConfirm={() => save(ask)}
    />
  )
}
