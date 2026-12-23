'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { notifyBankSyncUpdated } from '@/lib/transactions/bank-sync-signal'
import { nextReadFrom, OpenPaymentsClientError, switchOpenPaymentsAccount, type ConnectionReadState } from './open-payments-client'

/** One bank account to switch on or off. */
export interface AccountSwitchAsk {
  connection: ConnectionReadState & { id: string }
  uid: string
  /** What the rows call the account ("Plusgirokonto ••4308"). */
  label: string
  /** When the account's stored balance was read, which says how far back its next read goes. */
  balanceUpdatedAt: string | null
  /** What the switch was moved to. */
  enabled: boolean
  /** The account is marked to be printed on customer invoices. */
  onInvoices: boolean
}

/**
 * The confirmation before one account of a connection is switched on or off
 * (design convention 10: confirm up front). Off: nothing new is fetched,
 * everything already fetched stays, and an account marked for invoices is
 * still printed as a currency's default (the printed details are mirrored
 * from it whether it is on or off) but stops an invoice that names it. On:
 * from which day the bank is read, because an account that was off for
 * longer than that is missing the days in between, and with them a payment
 * the check before a reminder then cannot see.
 */
export function BankAccountSwitchDialog({ ask, onClose }: { ask: AccountSwitchAsk | null; onClose: () => void }) {
  if (!ask) return null
  // Keyed by the ask: each opening reads its own day, and one closed before its answer came is not opened by it.
  return <BankAccountSwitchBody key={`${ask.connection.id}:${ask.uid}:${ask.enabled}`} ask={ask} onClose={onClose} />
}

function BankAccountSwitchBody({ ask, onClose }: { ask: AccountSwitchAsk; onClose: () => void }) {
  const t = useTranslations('bank_account_switch')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { formatDateLong } = useFormat()
  /** The first day the next read asks the bank for (null while the first import is owed); undefined until it is known. */
  const [fetchedFrom, setFetchedFrom] = useState<string | null | undefined>(undefined)
  const { connection, enabled, balanceUpdatedAt } = ask

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void nextReadFrom(connection, balanceUpdatedAt).then((day) => {
      if (!cancelled) setFetchedFrom(day)
    })
    return () => {
      cancelled = true
    }
  }, [connection, enabled, balanceUpdatedAt])

  async function save() {
    let warnings
    try {
      warnings = await switchOpenPaymentsAccount(connection.id, ask.uid, enabled)
    } catch (error) {
      return getErrorMessage(error instanceof OpenPaymentsClientError ? error.body : null, { locale })
    }
    void invalidateReferenceData('ref:cash-accounts')
    notifyBankSyncUpdated()
    toast({
      title: enabled ? t('on_done') : t('off_done'),
      description: warnings.map((w) => (locale === 'en' ? w.message_en : w.message_sv)).join(' ') || undefined,
    })
  }

  const checking = enabled && fetchedFrom === undefined
  const onBody = [
    fetchedFrom ? t('on_body', { date: formatDateLong(fetchedFrom) }) : t('on_body_first_import'),
    ask.onInvoices ? t('on_invoices') : null,
  ].filter(Boolean).join('\n\n')
  const offBody = [t('off_body'), ask.onInvoices ? t('off_invoices') : null].filter(Boolean).join('\n\n')

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t(enabled ? 'on_title' : 'off_title', { account: ask.label })}
      description={checking ? <span className="sr-only">{t('on_checking')}</span> : enabled ? onBody : offBody}
      confirmLabel={t(enabled ? 'on_action' : 'off_action')}
      confirmDisabled={checking}
      onConfirm={save}
    >
      {checking && (
        <LateReveal className="space-y-2">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </LateReveal>
      )}
    </ConfirmDialog>
  )
}
