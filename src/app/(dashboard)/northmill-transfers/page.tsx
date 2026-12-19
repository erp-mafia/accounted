'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { cashAccountFetchBank } from '@/lib/cash-accounts/labels'
import { multiplyOre, parseAmountInput, roundOre } from '@/lib/money'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { NorthmillTransferReview } from '@/components/payments/NorthmillTransferReview'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { RecipientCheck, TransferRecipient } from '@/lib/payments/northmill/recipients'
import { PAYOUT_TYPES, type PayoutPot, type PayoutType } from '@/lib/payments/northmill/payout-types'
import type { NorthmillTransferPlan } from '@/lib/payments/northmill/transfer-plan'
import { cleanOwnNote, OWN_NOTE_MAX } from '@/lib/payments/northmill/own-note'
import { NORTHMILL_TRANSFER_CAPABILITIES, SAVINGS_MESSAGE_MAX, TRANSFER_MESSAGE_MAX, isNorthmillSavings, takesSavingsWithdrawal } from '@/lib/payments/northmill/transfer-capabilities'
import { AttnLine } from '@/components/ui/attn-line'
import { formatCurrency } from '@/lib/utils'
import { Checkbox } from '@/components/ui/checkbox'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'

export default function NorthmillTransfersPage() {
  const t = useTranslations('northmill_transfers')
  const locale = useLocale() as ErrorLocale
  const { cashAccounts } = useCashAccounts({ enabledOnly: true })
  const [kind, setKind] = useState<'internal' | 'external'>('internal')
  const [fromId, setFromId] = useState(''), [toId, setToId] = useState('')
  const [amount, setAmount] = useState(''), [date, setDate] = useState(todayIsoStockholm)
  const [message, setMessage] = useState(''), [ownNote, setOwnNote] = useState(''), [name, setName] = useState('')
  const [clearing, setClearing] = useState(''), [account, setAccount] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [review, setReview] = useState<{ signature: string; plan: NorthmillTransferPlan; check: RecipientCheck | null } | null>(null)
  const [recipients, setRecipients] = useState<TransferRecipient[]>([]), [recipientsFailed, setRecipientsFailed] = useState(false)
  const [recipientKey, setRecipientKey] = useState('new'), [remember, setRemember] = useState(false), [rememberFailed, setRememberFailed] = useState(false)
  const [pickedPayout, setPayoutType] = useState<PayoutType | ''>(''), [pots, setPots] = useState<PayoutPot[] | null>(null), [potsFailed, setPotsFailed] = useState(false)
  const { dialogProps, confirm } = useDestructiveConfirm()
  const saveKey = useRef<{ review: string; key: string } | null>(null)
  const [saved, setSaved] = useState<{ signature: string; id: string; status: string } | null>(null)
  const sources = cashAccounts.filter(row => row.currency === NORTHMILL_TRANSFER_CAPABILITIES.currency && cashAccountFetchBank(row) === 'northmill')
  const selectedFrom = fromId || sources[0]?.id || ''
  const source = sources.find(row => row.id === selectedFrom)
  const savingsSource = Boolean(source && isNorthmillSavings(source))
  const messageMax = savingsSource ? SAVINGS_MESSAGE_MAX : TRANSFER_MESSAGE_MAX
  // Typed before the savings account was chosen: kept, so the person shortens it.
  const messageTooLong = message.trim().length > messageMax
  const destinations = cashAccounts.filter(row => row.kind !== 'card' && row.currency === NORTHMILL_TRANSFER_CAPABILITIES.currency && row.id !== selectedFrom
    && (!savingsSource || takesSavingsWithdrawal(row)))
  // A savings withdrawal has one possible destination: nothing to choose.
  const lockedTo = savingsSource && destinations.length === 1
  const selectedTo = lockedTo ? destinations[0].id : toId
  const parsedAmount = parseAmountInput(amount)
  const amountOre = parsedAmount === null ? 0 : multiplyOre(roundOre(parsedAmount), 100)
  // A pot with nothing booked is no choice. Unread pots (a failed read) leave every type open: the server checks either way.
  const payoutTypes = PAYOUT_TYPES.filter(type => type === 'other' || potsFailed || (pots?.find(row => row.type === type)?.booked_ore ?? 0) > 0)
  const payoutReady = pots !== null || potsFailed
  const payoutType = !payoutReady ? '' : payoutTypes.length === 1 ? 'other' : payoutTypes.find(type => type === pickedPayout) ?? ''
  const toEmployee = payoutType !== '' && payoutType !== 'other'
  const choices = recipients.filter(row => toEmployee ? row.source === 'employee' : row.source !== 'employee')
  const payload = { kind, from_cash_account_id: selectedFrom, amount_ore: amountOre, execution_date: savingsSource ? todayIsoStockholm() : date, message,
    ...(ownNote.trim() ? { own_note: ownNote.trim() } : {}),
    ...(kind === 'internal' ? { to_cash_account_id: selectedTo } : { recipient: { name, clearing, account }, ...(payoutType ? { payout_type: payoutType } : {}) }) }
  const signature = JSON.stringify(payload)
  // A response for an older form can never become the current review.
  const plan = review?.signature === signature ? review.plan : null
  const chosen = choices.find(row => row.key === recipientKey) ?? null
  const pot = kind === 'external' ? pots?.find(row => row.type === payoutType) : undefined
  const overPot = pot && amountOre > pot.available_ore ? pot : null
  const changedFrom = plan && review?.check?.status === 'changed' ? review.check.previous : null
  // The form and the review take each other's place: start each from its top.
  const top = useRef<HTMLDivElement>(null), reviewing = Boolean(plan), wasReviewing = useRef(false)
  useEffect(() => {
    if (reviewing !== wasReviewing.current) top.current?.scrollIntoView()
    wasReviewing.current = reviewing
  }, [reviewing])
  const loadRecipients = useCallback(async () => {
    try {
      const response = await fetch('/api/payments/northmill/recipients', { cache: 'no-store' })
      if (!response.ok) { setRecipientsFailed(true); return }
      setRecipients((await response.json()).data as TransferRecipient[]); setRecipientsFailed(false)
    } catch { setRecipientsFailed(true) }
  }, [])
  const loadPots = useCallback(async () => {
    try {
      const response = await fetch('/api/payments/northmill/payout-pots', { cache: 'no-store' })
      if (!response.ok) { setPotsFailed(true); return }
      setPots((await response.json()).data as PayoutPot[]); setPotsFailed(false)
    } catch { setPotsFailed(true) }
  }, [])
  useEffect(() => { if (kind === 'external') { void loadRecipients(); void loadPots() } }, [kind, loadRecipients, loadPots])
  function choose(key: string) {
    const row = recipients.find(option => option.key === key)
    setRecipientKey(key); setRemember(false); setRememberFailed(false)
    setName(row?.name ?? ''); setClearing(row?.clearing ?? ''); setAccount(row?.account ?? '')
  }
  function choosePayout(type: PayoutType) {
    if ((type === 'other') !== (payoutType === 'other')) choose('new')
    setPayoutType(type)
  }
  async function removeRecipient(row: TransferRecipient) {
    await confirm({ title: t('remove_title'), description: t('remove_description', { name: row.name }),
      confirmLabel: t('remove_confirm'), cancelLabel: t('remove_keep'), variant: 'warning' }, async () => {
      const response = await fetch(`/api/payments/northmill/recipients/${row.id}`, { method: 'DELETE' })
      if (!response.ok) { setError(t('remove_failed')); return }
      choose('new'); await loadRecipients()
    })
  }
  async function preview() {
    setBusy(true); setError('')
    try {
      const response = await fetch('/api/payments/northmill/transfers/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: signature })
      const body = await response.json()
      if (!response.ok) { setError(getErrorMessage(body, { locale, fallback: t('failed') })); return }
      setReview({ signature, plan: body.data as NorthmillTransferPlan, check: (body.recipient_check ?? null) as RecipientCheck | null })
    } catch { setError(t('failed')) }
    finally { setBusy(false) }
  }
  async function saveDraft() {
    if (!plan) return
    const reviewed = `${signature}:${plan.digest}`
    if (saveKey.current?.review !== reviewed) saveKey.current = { review: reviewed, key: crypto.randomUUID() }
    setBusy(true); setError('')
    try {
      const response = await fetch('/api/payments/northmill/transfers/prepare', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: payload, review_digest: plan.digest, idempotency_key: saveKey.current.key }) })
      const body = await response.json()
      // A refused review cannot be saved again: the form asks for a new one.
      if (!response.ok) { setReview(null); setError(getErrorMessage(body, { locale, fallback: t('failed') })); return }
      setSaved({ signature, id: body.data.id, status: body.data.status })
      if (kind === 'external') await loadPots()
      if (kind === 'external' && !chosen && remember && plan.recipient) {
        // The draft is saved either way; only the list entry can fail here.
        try {
          const kept = await fetch('/api/payments/northmill/recipients', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(plan.recipient) })
          setRememberFailed(!kept.ok)
          if (kept.ok) await loadRecipients()
        } catch { setRememberFailed(true) }
      }
    } catch { setError(t('failed')) }
    finally { setBusy(false) }
  }
  /** An empty form after a saved draft; the accounts and the type stay chosen. */
  function startOver() {
    setReview(null); setSaved(null); setError(''); setAmount(''); setMessage(''); setOwnNote(''); choose('new')
  }
  return <div className="space-y-6">
    <PageHeader title={t('title')} />
    {plan ? <section ref={top} aria-label={t('review')} className="max-w-xl scroll-mt-24 space-y-4 rounded-lg border p-4">
      <p className="font-medium">{t('review')}</p>
      <NorthmillTransferReview plan={plan} />
      {changedFrom && <AttnLine>{t('recipient_changed', { name: plan.recipient?.name ?? '', account: changedFrom })}</AttnLine>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {saved?.signature === signature ? <div role="status" className="space-y-3">
        <p className="text-sm">{t(saved.status === 'draft' ? 'draft_saved' : 'order_existing')}</p>
        {rememberFailed && <p className="text-sm text-destructive">{t('remember_failed')}</p>}
        <div className="flex flex-wrap gap-2">
          <Button asChild><Link href="/payments">{t('open_payments')}</Link></Button>
          <Button variant="outline" disabled={busy} onClick={startOver}>{t('new_transfer')}</Button>
        </div>
      </div> : <>
        <div className="flex flex-wrap gap-2">
          <Button loading={busy} disabled={busy} onClick={() => void saveDraft()}>{t('save_draft')}</Button>
          <Button variant="outline" disabled={busy} onClick={() => { setReview(null); setError('') }}>{t('cancel')}</Button>
        </div>
        <p className="text-sm text-muted-foreground">{t('draft_only')}</p>
      </>}
    </section> : <div ref={top} className="max-w-xl scroll-mt-24 space-y-4">
      <p className="text-sm text-muted-foreground">{t('description')}</p>
      <div className="space-y-2"><Label htmlFor="transfer-kind">{t('kind')}</Label>
        <Select value={kind} onValueChange={value => setKind(value as 'internal' | 'external')}>
          <SelectTrigger id="transfer-kind"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="internal">{t('internal')}</SelectItem><SelectItem value="external" disabled={savingsSource}>{t('external')}</SelectItem></SelectContent>
        </Select>
      </div>
      <div className="space-y-2"><Label htmlFor="transfer-from">{t('from')}</Label>
        <Select value={selectedFrom} onValueChange={value => { setFromId(value); setToId(''); const picked = sources.find(row => row.id === value); if (picked && isNorthmillSavings(picked)) setKind('internal') }}>
          <SelectTrigger id="transfer-from"><SelectValue placeholder={t('choose')} /></SelectTrigger>
          <SelectContent>{sources.map(row => <SelectItem key={row.id} value={row.id}>{row.balance === null ? `${row.name || row.ledger_account} (${row.ledger_account})`
            : t('from_balance', { name: row.name || row.ledger_account, ledger: row.ledger_account, balance: formatCurrency(row.balance, row.currency) })}</SelectItem>)}</SelectContent>
        </Select>
        {source && source.balance !== null && source.balance_updated_at && <p className="text-sm text-muted-foreground">{t('balance_updated', { day: todayIsoStockholm(new Date(source.balance_updated_at)) })}</p>}
      </div>
      {kind === 'internal' ? <div className="space-y-2"><Label htmlFor="transfer-to">{t('to')}</Label>
        <Select value={selectedTo} onValueChange={setToId} disabled={lockedTo}>
          <SelectTrigger id="transfer-to"><SelectValue placeholder={t('choose')} /></SelectTrigger>
          <SelectContent>{destinations.map(row => <SelectItem key={row.id} value={row.id}>{row.name || row.ledger_account} ({row.ledger_account})</SelectItem>)}</SelectContent>
        </Select>{savingsSource && <p className="text-sm text-muted-foreground">{t('savings_help')}</p>}
      </div> : <>
        {payoutTypes.length > 1 || !payoutReady ? <div className="space-y-2"><Label htmlFor="transfer-payout">{t('payout_type')}</Label>
          <Select value={payoutType} onValueChange={value => choosePayout(value as PayoutType)} disabled={!payoutReady}>
            <SelectTrigger id="transfer-payout"><SelectValue placeholder={t('payout_choose')} /></SelectTrigger>
            <SelectContent>{payoutTypes.map(type => {
              const left = pots?.find(row => row.type === type)
              return <SelectItem key={type} value={type}>{left
                ? t('payout_available', { type: t(`payout_${type}`), available: formatCurrency(Math.max(0, left.available_ore) / 100) }) : t(`payout_${type}`)}</SelectItem>
            })}</SelectContent>
          </Select>
          {payoutType === 'other' && <p className="text-sm text-muted-foreground">{t('payout_other_help')}</p>}
        </div> : <p className="text-sm text-muted-foreground">{t('payout_none')}</p>}
        {potsFailed && <p className="text-sm text-muted-foreground">{t('pots_failed')}</p>}
        {toEmployee && choices.length === 0 && <p className="text-sm text-muted-foreground">{recipientsFailed ? t('employees_failed') : <>{t('employee_missing')} <Link className="underline" href="/salary/employees">{t('employee_open')}</Link></>}</p>}
        {payoutType && choices.length > 0 && <div className="space-y-2"><Label htmlFor="transfer-recipient">{t(toEmployee ? 'recipient_employee' : 'recipient_choice')}</Label>
          <Select value={chosen ? recipientKey : toEmployee ? '' : 'new'} onValueChange={choose}>
            <SelectTrigger id="transfer-recipient"><SelectValue placeholder={t('employee_choose')} /></SelectTrigger>
            <SelectContent>
              {!toEmployee && <SelectItem value="new">{t('recipient_new')}</SelectItem>}
              {(['saved', 'employee', 'supplier', 'previous'] as const).map(source => {
                const rows = choices.filter(row => row.source === source)
                return rows.length > 0 && <SelectGroup key={source}><SelectLabel>{t(`recipients_${source}`)}</SelectLabel>
                  {rows.map(row => <SelectItem key={row.key} value={row.key}>{row.name} ({row.clearing}-{row.account})</SelectItem>)}
                </SelectGroup>
              })}
            </SelectContent>
          </Select>
          {chosen?.source === 'supplier' && <p className="text-sm text-muted-foreground">{t('recipient_supplier_help')}</p>}
          {chosen?.id && <Button type="button" variant="outline" onClick={() => void removeRecipient(chosen)}>{t('remove_recipient')}</Button>}
        </div>}
        {recipientsFailed && !toEmployee && <p className="text-sm text-muted-foreground">{t('recipients_failed')}</p>}
        {!chosen && payoutType === 'other' && <>
        <div className="space-y-2"><Label htmlFor="transfer-name">{t('recipient')}</Label><Input id="transfer-name" value={name} onChange={event => setName(event.target.value)} autoComplete="off" /></div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-2"><Label htmlFor="transfer-clearing">{t('clearing')}</Label><Input id="transfer-clearing" value={clearing} onChange={event => setClearing(event.target.value)} inputMode="numeric" autoComplete="off" /></div>
          <div className="space-y-2"><Label htmlFor="transfer-account">{t('account')}</Label><Input id="transfer-account" value={account} onChange={event => setAccount(event.target.value)} inputMode="numeric" autoComplete="off" /></div>
        </div>
        <label className="flex items-center gap-2 text-sm"><Checkbox checked={remember} onCheckedChange={value => setRemember(value === true)} />{t('remember_recipient')}</label>
        </>}
      </>}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="space-y-2"><Label htmlFor="transfer-amount">{t('amount')}</Label><Input id="transfer-amount" value={amount} onChange={event => setAmount(event.target.value)} inputMode="decimal" /></div>
        {!savingsSource && <div className="space-y-2"><Label htmlFor="transfer-date">{t('date')}</Label><Input id="transfer-date" type="date" min={todayIsoStockholm()} value={date} onChange={event => setDate(event.target.value)} /></div>}
      </div>
      {overPot && <p role="alert" className="text-sm text-destructive">{t('pot_exceeded', { type: t(`payout_${overPot.type}`), available: formatCurrency(Math.max(0, overPot.available_ore) / 100) })}</p>}
      <div className="space-y-2"><Label htmlFor="transfer-message">{t('message')}</Label><Input id="transfer-message" maxLength={messageMax} value={message} onChange={event => setMessage(event.target.value)} />
        {messageTooLong ? <p role="alert" className="text-sm text-destructive">{t('message_too_long', { max: messageMax })}</p>
          : savingsSource && <p className="text-sm text-muted-foreground">{t('message_max', { max: messageMax })}</p>}
      </div>
      <div className="space-y-2"><Label htmlFor="transfer-own-note">{t('own_note_optional')}</Label>
        <Input id="transfer-own-note" maxLength={OWN_NOTE_MAX} value={ownNote} onChange={event => setOwnNote(cleanOwnNote(event.target.value))} autoComplete="off" />
        <p className="text-sm text-muted-foreground">{t('own_note_help')}</p>
      </div>
      <Button loading={busy} disabled={busy || !selectedFrom || !message.trim() || messageTooLong || amountOre <= 0 || !Number.isSafeInteger(amountOre) || (kind === 'internal' ? !selectedTo : !payoutType || (toEmployee && !chosen) || Boolean(overPot))} onClick={() => void preview()}>{t('review')}</Button>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>}
    <DestructiveConfirmDialog {...dialogProps} />
  </div>
}
