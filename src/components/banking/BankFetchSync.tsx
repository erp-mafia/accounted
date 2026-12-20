'use client'

import { getErrorMessage } from '@/lib/errors/get-error-message'
import { useState } from 'react'
import useSWR from 'swr'
import { useLocale, useTranslations } from 'next-intl'
import BankFetch from '@/components/banking/BankFetch'
import { NorthmillSyncDialog } from '@/components/payments/NorthmillSyncDialog'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { ArrowUpTrayIcon } from '@/components/icons'
import { refreshAccountLists } from '@/lib/bank-browser/refresh-account-lists'
import type { FetchBank } from '@/lib/cash-accounts/labels'

export interface SyncSummary {
  imported: number
  duplicates: number
  unread: number
  already_imported: boolean
  older_skipped?: number
  newest_before?: string
  /** Avanza: rows that got their nota as underlag in the same login. */
  notes?: number
  /** A file sync: the statement's closing balance, now the account's balance. */
  balance?: { date: string; amount: number }
}

/** Import a ready worker session's statement into one account (Synka). Throws with the server's code. */
export async function syncSession(bank: FetchBank, sessionId: string, cashAccountId: string): Promise<SyncSummary> {
  const response = await fetch(`/api/import/${bank}/${sessionId}/sync`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cash_account_id: cashAccountId }),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    const failure: unknown = body?.error
    const code = typeof failure === 'string' ? failure : body?.error?.code ?? 'SYNC_FAILED'
    throw Object.assign(new Error(getErrorMessage(body, { fallback: 'SYNC_FAILED' })), { code })
  }
  return body.data as SyncSummary
}

/**
 * Synka an Avanza or Northmill account: BankID login, the statement is fetched and its new rows
 * go straight into the account (rows already there are skipped), like a bank connection's sync.
 * `resolveAccount` (adding a Northmill account): the account comes from the statement itself.
 */
export function BankFetchSync({ bank, cashAccountId, discover = false, resolveAccount, onSynced, disabled = false }: {
  bank: FetchBank
  cashAccountId?: string
  discover?: boolean
  resolveAccount?: (sessionId: string, choice?: { label: string; type: string; name?: string }) => Promise<string | null>
  onSynced?: (summary: SyncSummary) => void
  disabled?: boolean
}) {
  const t = useTranslations('bank_sync_fetch')
  const [summary, setSummary] = useState<SyncSummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const onReady = async (sessionId: string, choice?: { label: string; type: string; name?: string }) => {
    setBusy(true); setError(null)
    try {
      const accountId = cashAccountId ?? (resolveAccount ? await resolveAccount(sessionId, choice) : null)
      if (!accountId) return
      const result = await syncSession(bank, sessionId, accountId)
      setSummary(result)
      refreshAccountLists()
      onSynced?.(result)
    } catch (failure) {
      const code = failure && typeof failure === 'object' && 'code' in failure ? failure.code : 'SYNC_FAILED'
      setError(code === 'BANK_FILE_ACCOUNT_MISMATCH' || code === 'ACCOUNT_MISMATCH' ? t('wrong_account') : getErrorMessage(failure, { fallback: t('failed') }))
      void fetch(`/api/import/${bank}/${sessionId}`, { method: 'DELETE', keepalive: true }).catch(() => { /* The worker's TTL closes it anyway. */ })
    } finally {
      setBusy(false)
    }
  }

  if (summary) {
    return <p role="status" className="text-sm">
      {summary.already_imported || summary.imported === 0
        ? t('nothing_new')
        : t('done', { imported: summary.imported, duplicates: summary.duplicates })}
      {summary.unread > 0 ? ` ${t('unread', { count: summary.unread })}` : ''}
      {(summary.notes ?? 0) > 0 ? ` ${t('notes_attached', { count: summary.notes ?? 0 })}` : ''}
    </p>
  }
  return <div className="space-y-2">
    <BankFetch bank={bank} bare autoStart={!discover || undefined} autoContinue discover={discover}
      cashAccountId={cashAccountId} disabled={disabled || busy} onReady={onReady} />
    {busy && <p role="status" className="text-sm text-muted-foreground">{t('importing')}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>
}

/** "Synka <konto>" for an Avanza or Northmill account, from Transaktioner or Konton. */
export function BankFetchSyncDialog({ account, onClose, onSynced }: {
  account: { id: string; name: string; bank: FetchBank } | null
  onClose: () => void
  onSynced?: () => void
}) {
  const t = useTranslations('bank_sync_fetch')
  // With Northmill's payments on, one login reads the payments too, as Synka on Betalningar does.
  const northmill = account?.bank === 'northmill'
  const { data: payments, isLoading } = useSWR(northmill ? '/api/payments/northmill/session' : null,
    async (url: string) => { const response = await fetch(url, { cache: 'no-store' }); return response.ok ? await response.json() as { enabled: boolean } : { enabled: false } })
  const [plain, setPlain] = useState<string | null>(null)
  if (account && northmill && plain !== account.id) {
    if (isLoading) return null
    if (payments?.enabled) return <NorthmillSyncDialog key={account.id} cashAccountId={account.id} onUnavailable={() => setPlain(account.id)} onClose={onClose} onDone={() => onSynced?.()} />
  }
  return (
    <Dialog open={account !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>{t('title', { account: account?.name ?? '' })}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        {account && <BankFetchSync key={account.id} bank={account.bank} cashAccountId={account.id} onSynced={onSynced} />}
      </DialogContent>
    </Dialog>
  )
}

/**
 * "Synka från fil" for a bank account without a connection: the person picks the bank's
 * statement file and its rows go straight into this account, like a sync (the format is
 * recognised from the file; rows already there are skipped). No review step.
 */
export function FileSyncDialog({ account, onClose, onSynced }: {
  account: { id: string; name: string } | null
  onClose: () => void
  onSynced?: (summary: SyncSummary) => void
}) {
  const t = useTranslations('bank_sync_fetch')
  const tCommon = useTranslations('common')
  const errorLocale = useLocale() === 'en' ? 'en' : 'sv'
  const locale = errorLocale === 'en' ? 'en-SE' : 'sv-SE'
  const [summary, setSummary] = useState<SyncSummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const close = () => { setSummary(null); setError(null); onClose() }

  const upload = async (file: File | undefined) => {
    if (!file || !account) return
    setBusy(true); setError(null); setSummary(null)
    try {
      const form = new FormData()
      form.append('file', file)
      const res = await fetch(`/api/cash-accounts/${account.id}/sync-file`, { method: 'POST', body: form })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        const failure: unknown = body?.error
        const code = typeof failure === 'string' ? failure : body?.error?.code ?? 'SYNC_FAILED'
        setError(code === 'BANK_FILE_ACCOUNT_MISMATCH' ? t('wrong_account')
          : code === 'BANK_FILE_UNREADABLE' ? t('file_unreadable') : getErrorMessage(body, { locale: errorLocale, fallback: t('failed') }))
        return
      }
      const result = body.data as SyncSummary
      setSummary(result)
      refreshAccountLists()
      onSynced?.(result)
    } catch {
      setError(t('failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={account !== null} onOpenChange={(open) => { if (!open) close() }}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>{t('file_title', { account: account?.name ?? '' })}</DialogTitle>
          <DialogDescription>{t('file_description')}</DialogDescription>
        </DialogHeader>
        {summary ? (
          <p role="status" className="text-sm">
            {summary.already_imported || summary.imported === 0 ? t('nothing_new') : t('done', { imported: summary.imported, duplicates: summary.duplicates })}
            {summary.unread > 0 ? ` ${t('unread', { count: summary.unread })}` : ''}
            {(summary.notes ?? 0) > 0 ? ` ${t('notes_attached', { count: summary.notes ?? 0 })}` : ''}
            {(summary.older_skipped ?? 0) > 0 ? ` ${t('older_skipped', { count: summary.older_skipped ?? 0, date: summary.newest_before ?? '' })}` : ''}
            {summary.balance ? ` ${t('balance_set', { amount: new Intl.NumberFormat(locale, { style: 'currency', currency: 'SEK' }).format(summary.balance.amount), date: summary.balance.date })}` : ''}
          </p>
        ) : (
          <label className="flex cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed p-6 text-sm text-muted-foreground hover:bg-secondary/60">
            <ArrowUpTrayIcon className="h-5 w-5" />
            {busy ? t('importing') : t('file_pick')}
            <input type="file" className="sr-only" accept=".csv,.txt,.xls,.xlsx,.xml,.pdf" disabled={busy}
              onChange={(e) => { void upload(e.target.files?.[0]); e.target.value = '' }} />
          </label>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={busy}>{summary ? tCommon('close') : tCommon('cancel')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
