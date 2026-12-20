'use client'

import { isBankCashAccount } from '@/lib/cash-accounts/invoice-payee-rules'
import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { BankFetchSync } from '@/components/banking/BankFetchSync'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { refreshAccountLists } from '@/lib/bank-browser/refresh-account-lists'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { FETCH_BANKS, type FetchBank } from '@/lib/cash-accounts/fetch-banks'


/**
 * A bank account that rows come into through a BankID fetch (Avanza, Northmill). A bank can have
 * several. Avanza: typed in with the depå's number, which is how the fetch keeps other accounts of
 * the same login out. Northmill: log in, pick one of the accounts the login holds; its statement
 * names the number and the account is created from that. Then on to the review of the statement.
 */
export default function AddFetchBankAccountDialog({ bank, onOpenChange }: { bank: FetchBank | null; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('accounts_v2')
  const tCommon = useTranslations('common')
  const locale = useLocale()
  const info = bank ? FETCH_BANKS[bank] : null
  const [name, setName] = useState('')
  const [clearing, setClearing] = useState('')
  const [number, setNumber] = useState('')
  const [ledger, setLedger] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Avanza: the account just created, now being synced.
  const [created, setCreated] = useState<string | null>(null)
  const [synced, setSynced] = useState(false)
  // The account the picked one became: created now, or the one that already had its number.
  const [added, setAdded] = useState<{ name: string; ledger: string; existed: boolean } | null>(null)

  // Only new accounts are added here: a ledger account a bank account already uses is refused
  // before any login (an existing account is tied to a bank with Koppla in the account list).
  const { cashAccounts } = useCashAccounts()
  const ledgerTaken = isBankCashAccount({ ledger_account: ledger }) && cashAccounts.some((a) => a.ledger_account === ledger)
  const digits = number.replace(/\D/g, '')
  const clearingDigits = clearing.replace(/\D/g, '')
  const canSubmit = Boolean(info) && /^\d{6,12}$/.test(digits) && (!clearingDigits || /^\d{4,5}$/.test(clearingDigits))
    && (!ledger || isBankCashAccount({ ledger_account: ledger })) && !ledgerTaken && !submitting

  const close = () => {
    setName(''); setClearing(''); setNumber(''); setLedger(''); setError(null); setCreated(null); setSynced(false); setAdded(null)
    onOpenChange(false)
  }

  /** Create the account; its id, or null with the error shown. */
  const create = async (accountName: string, accountNumber: string, clearingNumber: string | null, savings?: { bankgiro: string }): Promise<string | null> => {
    if (!info) return null
    const res = await fetch('/api/cash-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: accountName,
        currency: 'SEK',
        ...(ledger ? { ledger_account: ledger } : {}),
        invoice_payee: false,
        // A savings account has no account number: its Bankgiro and its OCR (the bank's reference) instead.
        ...(savings
          ? { payee: { bank_name: info.bankName, bankgiro: savings.bankgiro }, external_reference: accountNumber }
          : { payee: { bank_name: info.bankName, account_number: accountNumber, ...(clearingNumber ? { clearing_number: clearingNumber } : {}) } }),
      }),
    })
    const body = await res.json().catch(() => null)
    if (!res.ok) {
      setError(getErrorMessage(body, { statusCode: res.status, locale: locale === 'en' ? 'en' : 'sv' }))
      return null
    }
    refreshAccountLists()
    const account = (body?.data ?? null) as { id?: string; name?: string; ledger_account?: string } | null
    if (account?.id) setAdded({ name: account.name ?? accountName, ledger: account.ledger_account ?? '', existed: false })
    return account?.id ?? null
  }

  const submit = async () => {
    if (!bank || !info || !canSubmit) return
    setSubmitting(true); setError(null)
    try {
      const id = await create(name.trim() || info.defaultAccountName, digits, clearingDigits || null)
      // On to its first sync, here in the dialog.
      if (id) setCreated(id)
    } catch (err) {
      setError(getErrorMessage(err, { locale: locale === 'en' ? 'en' : 'sv' }))
    } finally {
      setSubmitting(false)
    }
  }

  /**
   * Northmill: the picked account's statement is in the worker session. Its Kontonummer makes the
   * account (or finds the one that already has it); the sync then puts the rows on it.
   */
  const resolveAccount = async (sessionId: string, choice?: { label: string; type: string; name?: string }): Promise<string | null> => {
    setError(null)
    const [statusRes, listRes] = await Promise.all([
      fetch(`/api/import/${bank}/${sessionId}`, { cache: 'no-store' }),
      fetch(`/api/import/${bank}`, { cache: 'no-store' }),
    ])
    const status = statusRes.ok ? await statusRes.json() as { statementAccount?: { clearing: string | null; number: string; kind?: 'savings'; bankgiro?: string } | null } : null
    const statement = status?.statementAccount ?? null
    if (!statement) {
      setError(t('add_fetch_no_number'))
      return null
    }
    const listed = listRes.ok ? await listRes.json() as { accounts?: { id: string; name: string; number: string }[] } : null
    const existing = listed?.accounts?.find((a) => a.number === statement.number)
    if (existing) {
      setAdded({ name: existing.name, ledger: '', existed: true })
      return existing.id
    }
    return create(
      // The name the account has at the bank, else the bank and the kind of account.
      name.trim() || choice?.name?.trim().slice(0, 100) || (choice ? `${info?.name} ${choice.type.toLowerCase()}` : info?.defaultAccountName ?? ''),
      statement.number, statement.clearing,
      statement.kind === 'savings' && statement.bankgiro ? { bankgiro: statement.bankgiro } : undefined,
    )
  }
  const pickAtBank = info?.pickAccountAtBank === true

  return (
    <Dialog open={bank !== null} onOpenChange={(open) => { if (!open) close() }}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>{t('add_fetch_title', { bank: info?.name ?? '' })}</DialogTitle>
          <DialogDescription>{pickAtBank ? t('add_fetch_discover_description', { bank: info?.name ?? '' }) : t('add_fetch_description', { bank: info?.name ?? '' })}</DialogDescription>
        </DialogHeader>
        {created && bank ? (
          <div className="space-y-3">
            {added && <p role="status" className="text-sm font-medium">
            {added.existed ? t('add_fetch_existing_found', { name: added.name }) : t('add_fetch_added', { name: added.name, ledger: added.ledger })}
          </p>}
            <BankFetchSync bank={bank} cashAccountId={created} onSynced={() => setSynced(true)} />
          </div>
        ) : <div className="space-y-4">
          {!added && <>
          <div className="space-y-1.5">
            <Label htmlFor="fetch-account-name">{t('add_fetch_name')}</Label>
            <Input id="fetch-account-name" value={name} placeholder={pickAtBank ? t('add_fetch_name_from_bank', { bank: info?.name ?? '' }) : info?.defaultAccountName} onChange={(e) => setName(e.target.value)} maxLength={100} />
          </div>
          {!pickAtBank && <div className="flex gap-3">
            {info?.clearing && (
              <div className="w-28 space-y-1.5">
                <Label htmlFor="fetch-account-clearing">{t('add_fetch_clearing')}</Label>
                <Input id="fetch-account-clearing" inputMode="numeric" value={clearing} onChange={(e) => setClearing(e.target.value)} maxLength={6} />
              </div>
            )}
            <div className="flex-1 space-y-1.5">
              <Label htmlFor="fetch-account-number">{t('add_fetch_number')}</Label>
              <Input id="fetch-account-number" inputMode="numeric" value={number} onChange={(e) => setNumber(e.target.value)} maxLength={20} />
            </div>
          </div>}
          <div className="space-y-1.5">
            <Label htmlFor="fetch-account-ledger">{t('add_fetch_ledger')}</Label>
            <Input id="fetch-account-ledger" inputMode="numeric" value={ledger} placeholder="19xx" onChange={(e) => setLedger(e.target.value.trim())} maxLength={4} className="w-28" />
            {ledgerTaken
              ? <p role="alert" className="text-xs text-destructive">{t('add_fetch_ledger_taken', { ledger })}</p>
              : <p className="text-xs text-muted-foreground">{t('add_fetch_ledger_hint')}</p>}
          </div>
          </>}
          {added && <p role="status" className="text-sm font-medium">
            {added.existed ? t('add_fetch_existing_found', { name: added.name }) : t('add_fetch_added', { name: added.name, ledger: added.ledger })}
          </p>}
          {pickAtBank && bank && !ledgerTaken && <BankFetchSync bank={bank} discover resolveAccount={resolveAccount} onSynced={() => setSynced(true)} />}
          {error && <div className="text-[13px] text-destructive" role="alert">{error}</div>}
        </div>}
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={submitting}>{synced ? tCommon('close') : tCommon('cancel')}</Button>
          {!pickAtBank && !created && <Button onClick={() => void submit()} disabled={!canSubmit} loading={submitting}>{t('add_fetch_submit', { bank: info?.name ?? '' })}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
