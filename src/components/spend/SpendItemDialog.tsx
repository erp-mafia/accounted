'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { isAccountNumber } from '@/lib/invariants'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { useSpendKindText, useSpendReasonText } from './reason-text'
import SpendVoucherPicker from './SpendVoucherPicker'
import type { SpendItemDetailJson } from './types'

interface Props {
  itemId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onBooked: () => void
}

const NUM = 'text-right tabular-nums'
const SECTION = 'font-sans text-xs font-medium text-muted-foreground'

/**
 * One card or spend platform expense: how it was coded at the provider, the
 * receipts that came with it, what a person must look at, and the verifikat
 * it books as. Booking is confirmed here, up front (convention 10): the
 * outcome sentence says what the click does, and the request pins the
 * version shown (expected_raw_sha256), so a newer export can never be
 * booked unseen. An expense Kortköp does not book (representation with
 * Swedish VAT, reverse charge without its receipt) or whose verifikat a
 * storno reversed is closed by linking the verifikat a person booked by hand
 * (SpendVoucherPicker).
 */
export default function SpendItemDialog({ itemId, open, onOpenChange, onBooked }: Props) {
  const t = useTranslations('spend')
  const errorLocale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  const { toast } = useToast()
  const reasonText = useSpendReasonText()
  const kindText = useSpendKindText()
  const [detail, setDetail] = useState<SpendItemDetailJson | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  /** The version the person said they looked at: a newer one shown after a 409 needs a new look. */
  const [acknowledgedVersion, setAcknowledgedVersion] = useState<string | null>(null)
  const [debitAccount, setDebitAccount] = useState('')
  const [booking, setBooking] = useState(false)
  const [linking, setLinking] = useState(false)

  const load = useCallback(async () => {
    setLoadFailed(false)
    try {
      const res = await fetch(`/api/spend/items/${itemId}`)
      if (!res.ok) throw new Error(`item failed: ${res.status}`)
      const json = (await res.json()) as { data: SpendItemDetailJson }
      setDetail(json.data)
    } catch {
      setLoadFailed(true)
    }
  }, [itemId])

  useEffect(() => {
    if (open) void load()
    else setLinking(false)
  }, [open, load])

  const item = detail?.item ?? null
  const version = item ? `${item.id}:${item.raw_sha256}` : null
  const acknowledged = version !== null && acknowledgedVersion === version
  const booked = Boolean(item?.journal_entry_id)
  const needsAck = !!detail && detail.reasons.length > 0
  const needsDebitAccount = !!detail && detail.reasons.some((r) => r.code === 'counter_account_needed')
  // Bookable only while the server proposes a verifikat (or waits for the debit
  // account): one the live checks refuse now, a period locked since it
  // arrived, shows why and no booking controls.
  const proposesEntry = !!detail && (needsDebitAccount || detail.proposal.lines.length > 0)
  const bookable =
    !!item && !booked && (item.status === 'ready' || item.status === 'review') && item.ack_outcome === 'received' && proposesEntry
  const debitAccountValid = isAccountNumber(debitAccount)
  // A verifikat booked by hand may close it: held here, or released by a storno.
  const link = detail?.link ?? null
  const linkable = canWrite && link?.linkable === true
  const released = link?.released_entry_id ? link.entry : null
  const linkedByHand = booked && !released && link?.entry && link.entry.source_type !== 'spend_item' ? link.entry : null
  const canBook =
    canWrite &&
    bookable &&
    (!needsAck || acknowledged) &&
    (needsDebitAccount ? debitAccountValid : detail!.proposal.lines.length > 0)

  async function book() {
    if (!item) return
    setBooking(true)
    try {
      const res = await fetch(`/api/spend/items/${item.id}/book`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expected_raw_sha256: item.raw_sha256,
          ...(needsAck ? { acknowledge_review: true } : {}),
          ...(needsDebitAccount ? { debit_account: debitAccount } : {}),
        }),
      })
      const json = await res.json()
      if (!res.ok || json.error) {
        toast({
          title: t('book_failed'),
          description: getErrorMessage(json, { context: 'transaction', statusCode: res.status, locale: errorLocale }),
          variant: 'destructive',
        })
        if (res.status === 409) void load()
        return
      }
      const voucher = json.data?.voucher_series && json.data?.voucher_number ? formatVoucher(json.data) : ''
      // Booked, with what is left for a person (a receipt that could not be linked).
      const warning = (json.warnings as Array<{ message_sv: string; message_en: string }> | undefined)?.[0]
      toast({ title: t('booked_toast', { voucher }), ...(warning ? { description: errorLocale === 'en' ? warning.message_en : warning.message_sv } : {}) })
      onBooked()
    } catch {
      toast({ title: t('book_failed'), variant: 'destructive' })
    } finally {
      setBooking(false)
    }
  }

  const expense = item?.expense ?? null
  const lines = detail?.proposal.lines ?? []
  const totalDebit = lines.reduce((sum, l) => sum + l.debit_amount, 0)
  const totalCredit = lines.reduce((sum, l) => sum + l.credit_amount, 0)
  const title = item ? `${kindText(item.kind)}${item.merchant_name ? ` ${item.merchant_name}` : ''}` : t('dialog_title_loading')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {item && detail
              ? t('dialog_description', {
                  date: formatDate(item.expense_date),
                  amount: formatCurrency(item.amount, item.currency),
                  person: item.person_name ?? t('unknown_person'),
                  provider: detail.connection.provider_name,
                })
              : null}
          </DialogDescription>
        </DialogHeader>

        {loadFailed ? (
          <div className="space-y-4 py-6 text-center">
            <p className="text-[13px] text-muted-foreground">{t('load_failed')}</p>
            <Button variant="outline" onClick={() => void load()}>
              {t('retry')}
            </Button>
          </div>
        ) : !detail || !item || !expense ? (
          <div className="space-y-2">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
        ) : (
          <div className="space-y-6">
            {item.status === 'rejected' ? (
              <div className="space-y-2">
                <AttnLine>{t('rejected_intro', { provider: detail.connection.provider_name })}</AttnLine>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {item.reasons.map((reason, i) => (
                    <li key={i}>{reasonText(reason)}</li>
                  ))}
                </ul>
              </div>
            ) : detail.reasons.length > 0 && !booked ? (
              <div className="space-y-2">
                <AttnLine>{t('review_intro')}</AttnLine>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {detail.reasons.map((reason, i) => (
                    <li key={i}>{reasonText(reason)}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {item.status === 'no_entry' ? <p className="text-[13px] text-muted-foreground">{t('no_entry_explained')}</p> : null}
            {item.changed_after_booking ? <AttnLine>{t('changed_after_booking')}</AttnLine> : null}
            {item.ack_outcome === null && item.status !== 'rejected' ? (
              <p className="text-[13px] text-muted-foreground">{t('still_receiving')}</p>
            ) : null}

            {expense.lines.length > 0 ? (
              <section className="space-y-2">
                <h3 className={SECTION}>{t('section_coding')}</h3>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('col_account')}</TableHead>
                      <TableHead>{t('col_vat_code')}</TableHead>
                      <TableHead>{t('col_dimensions')}</TableHead>
                      <TableHead className="text-right">{t('col_amount')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {expense.lines.map((l, i) => (
                      <TableRow key={i}>
                        <TableCell className="tabular-nums">{l.account ?? ''}</TableCell>
                        <TableCell className="text-muted-foreground">{l.vat?.code ?? ''}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {Object.entries(l.dimensions).map(([dim, value]) => `${dim}: ${value}`).join(', ')}
                        </TableCell>
                        <TableCell className={NUM}>{formatCurrency(l.amount, item.currency)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {expense.note ? <p className="text-xs text-muted-foreground">{expense.note}</p> : null}
                {expense.attendees.length > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t('attendees', { names: expense.attendees.map((a) => (a.company ? `${a.name} (${a.company})` : a.name)).join(', ') })}
                  </p>
                ) : null}
              </section>
            ) : null}

            <section className="space-y-2">
              <h3 className={SECTION}>{t('section_receipts')}</h3>
              {item.document_ids.length === 0 ? (
                <p className="text-[13px] text-muted-foreground">{t('no_receipt')}</p>
              ) : (
                <ul className="space-y-1 text-[13px]">
                  {item.document_ids.map((documentId, i) => (
                    <li key={documentId}>
                      <a
                        href={`/api/documents/${documentId}/inline`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline decoration-border underline-offset-4 hover:text-foreground"
                      >
                        {t('receipt_label', { number: i + 1 })}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {needsDebitAccount && bookable ? (
              <div className="space-y-2">
                <Label htmlFor="spend-debit-account">{t('debit_account_label')}</Label>
                <Input
                  id="spend-debit-account"
                  inputMode="numeric"
                  maxLength={4}
                  value={debitAccount}
                  onChange={(e) => setDebitAccount(e.target.value.replace(/\D/g, ''))}
                  className="w-32 tabular-nums"
                />
                <p className="text-xs text-muted-foreground">{t('debit_account_help')}</p>
              </div>
            ) : null}

            {lines.length > 0 ? (
              <section className="space-y-2">
                <h3 className={SECTION}>{booked ? t('section_lines_booked') : t('section_lines')}</h3>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('col_account')}</TableHead>
                      <TableHead>{t('col_text')}</TableHead>
                      <TableHead className="text-right">{t('col_debit')}</TableHead>
                      <TableHead className="text-right">{t('col_credit')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {lines.map((l, i) => (
                      <TableRow key={i}>
                        <TableCell className="tabular-nums">{l.account_number}</TableCell>
                        <TableCell className="text-muted-foreground">{l.line_description ?? ''}</TableCell>
                        <TableCell className={NUM}>{l.debit_amount ? formatCurrency(l.debit_amount) : ''}</TableCell>
                        <TableCell className={NUM}>{l.credit_amount ? formatCurrency(l.credit_amount) : ''}</TableCell>
                      </TableRow>
                    ))}
                    <TableRow>
                      <TableCell />
                      <TableCell className="font-medium">{t('total')}</TableCell>
                      <TableCell className={cn(NUM, 'font-medium')}>{formatCurrency(totalDebit)}</TableCell>
                      <TableCell className={cn(NUM, 'font-medium')}>{formatCurrency(totalCredit)}</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </section>
            ) : null}

            {needsAck && bookable ? (
              <label className="flex items-center gap-2 text-[13px]">
                <Checkbox checked={acknowledged} onCheckedChange={(v) => setAcknowledgedVersion(v === true ? version : null)} />
                <span>{t('acknowledge')}</span>
              </label>
            ) : null}

            {linking && linkable ? (
              <SpendVoucherPicker
                itemId={item.id}
                rawSha256={item.raw_sha256}
                currentEntryId={item.journal_entry_id ?? null}
                amount={item.amount}
                currency={item.currency}
                onCancel={() => setLinking(false)}
                onStale={() => void load()}
                onLinked={() => {
                  setLinking(false)
                  onBooked()
                }}
              />
            ) : released ? (
              <AttnLine>{t('released_outcome', { voucher: released.voucher_number ? formatVoucher(released) : '' })}</AttnLine>
            ) : booked ? (
              <p className="text-[13px]">
                {linkedByHand
                  ? t('linked_outcome', { voucher: linkedByHand.voucher_number ? formatVoucher(linkedByHand) : '' })
                  : t('booked_outcome')}{' '}
                <Link href={`/bookkeeping/${item.journal_entry_id}`} className="underline decoration-border underline-offset-4 hover:text-foreground">
                  {t('open_voucher')}
                </Link>
              </p>
            ) : canBook ? (
              <p className="text-[13px] text-muted-foreground">{t('confirm_outcome')}</p>
            ) : linkable && !bookable ? (
              <p className="text-[13px] text-muted-foreground">{t('link_hint_held')}</p>
            ) : null}
          </div>
        )}

        <DialogFooter>
          {expense?.providerUrl ? (
            <Button variant="outline" asChild>
              <a href={expense.providerUrl} target="_blank" rel="noopener noreferrer">
                {t('open_at_provider', { provider: detail?.connection.provider_name ?? '' })}
              </a>
            </Button>
          ) : null}
          {linkable && !linking ? (
            <Button variant={bookable ? 'outline' : 'default'} onClick={() => setLinking(true)}>
              {t('link_button')}
            </Button>
          ) : null}
          {bookable && !linking ? (
            <Button onClick={() => void book()} disabled={!canBook} loading={booking}>
              {t('book_button')}
            </Button>
          ) : linking ? null : (
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              {t('close')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
