'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { BankFetchSync } from '@/components/banking/BankFetchSync'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { refreshAccountLists } from '@/lib/bank-browser/refresh-account-lists'
import { FETCH_BANKS, FETCH_BANK_IDS, type FetchBank } from '@/lib/cash-accounts/fetch-banks'

type StatementAccount = { clearing: string | null; number: string; kind?: 'savings'; bankgiro?: string }

/**
 * "Koppla": tie an existing bank account (a plain one, or one disconnected from a fetch) to
 * Avanza or Northmill, then sync it. Northmill: log in and pick the account at the bank; its
 * statement's number goes onto this account. Avanza: the depå's number, typed. New accounts are
 * added under Lägg till konto instead.
 */
export default function ConnectFetchAccountDialog({ account, onClose, onConnected }: {
  account: { id: string; name: string } | null
  onClose: () => void
  onConnected?: () => void
}) {
  const t = useTranslations('accounts_v2')
  const tCommon = useTranslations('common')
  const locale = useLocale()
  const [bank, setBank] = useState<FetchBank | null>(null)
  const [number, setNumber] = useState('')
  const [connected, setConnected] = useState(false)
  const [synced, setSynced] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const info = bank ? FETCH_BANKS[bank] : null

  const close = () => {
    setBank(null); setNumber(''); setConnected(false); setSynced(false); setError(null)
    onClose()
  }

  const connect = async (body: Record<string, string>): Promise<boolean> => {
    if (!account || !bank) return false
    const res = await fetch(`/api/cash-accounts/${account.id}/connect`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bank, ...body }),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok) {
      setError(getErrorMessage(json, { statusCode: res.status, locale: locale === 'en' ? 'en' : 'sv' }))
      return false
    }
    setConnected(true)
    refreshAccountLists()
    onConnected?.()
    return true
  }

  /** Avanza: the typed depå number. */
  const connectTyped = async () => {
    setBusy(true); setError(null)
    try { await connect({ account_number: number.replace(/\D/g, '') }) } finally { setBusy(false) }
  }

  /** Northmill: the picked account's statement names its number (or a savings account's OCR). */
  const resolveAccount = async (sessionId: string): Promise<string | null> => {
    setError(null)
    const res = await fetch(`/api/import/${bank}/${sessionId}`, { cache: 'no-store' })
    const status = res.ok ? await res.json() as { statementAccount?: StatementAccount | null } : null
    const statement = status?.statementAccount
    if (!statement || !account) {
      setError(t('add_fetch_no_number'))
      return null
    }
    const ok = await connect(statement.kind === 'savings'
      ? { external_reference: statement.number, ...(statement.bankgiro ? { bankgiro: statement.bankgiro } : {}) }
      : { account_number: statement.number, ...(statement.clearing ? { clearing_number: statement.clearing } : {}) })
    return ok ? account.id : null
  }

  return (
    <Dialog open={account !== null} onOpenChange={(open) => { if (!open) close() }}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>{t('connect_title', { account: account?.name ?? '' })}</DialogTitle>
          <DialogDescription>{info ? t('connect_description_bank', { bank: info.name }) : t('connect_description')}</DialogDescription>
        </DialogHeader>
        {!bank ? (
          <ul className="space-y-2">
            {FETCH_BANK_IDS.map((id) => (
              <li key={id}>
                <Button variant="outline" size="lg" className="h-auto w-full justify-start gap-3" onClick={() => setBank(id)}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={FETCH_BANKS[id].logo} alt="" className="h-5 w-5 rounded-sm object-contain" />
                  {FETCH_BANKS[id].name}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="space-y-4">
            {connected && !synced && <p role="status" className="text-sm font-medium">{t('connect_done', { account: account?.name ?? '', bank: info?.name ?? '' })}</p>}
            {info?.pickAccountAtBank ? (
              <BankFetchSync bank={bank} discover resolveAccount={resolveAccount} onSynced={() => setSynced(true)} />
            ) : connected && account ? (
              <BankFetchSync bank={bank} cashAccountId={account.id} onSynced={() => setSynced(true)} />
            ) : (
              <div className="space-y-1.5">
                <Label htmlFor="connect-account-number">{t('add_fetch_number')}</Label>
                <Input id="connect-account-number" inputMode="numeric" value={number} onChange={(e) => setNumber(e.target.value)} maxLength={20} />
              </div>
            )}
            {error && <div className="text-[13px] text-destructive" role="alert">{error}</div>}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={busy}>{synced ? tCommon('close') : tCommon('cancel')}</Button>
          {bank && !info?.pickAccountAtBank && !connected && (
            <Button onClick={() => void connectTyped()} disabled={!/^\d{6,12}$/.test(number.replace(/\D/g, ''))} loading={busy}>
              {t('connect_action', { bank: info?.name ?? '' })}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
