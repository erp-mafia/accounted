'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useDialogFailure,
  DialogConsequence,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { AttnLine } from '@/components/ui/attn-line'
import {
  paymentOnFile,
  RecordedPaymentDialog,
  type PaymentAnswers,
  type PaymentOnFile,
} from '@/components/invoices/RecordedPaymentDialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { cashAccountBankName } from '@/lib/cash-accounts/labels'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatCurrency } from '@/lib/utils'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { refundLedgerAmount } from '@/lib/invoices/credit-note-refund-plan'
import { readCreditNoteBookedOre } from '@/lib/invoices/credit-note-booked-ore'
import { createClient } from '@/lib/supabase/client'
import { useCompany } from '@/contexts/CompanyContext'
import type { InvoiceWithRelations } from '@/components/invoices/types'

/** The receivable the credit note left the customer's credit on (1510). */
const RECEIVABLE_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'accounts_receivable')

interface BookedCandidate {
  journal_entry_id: string
  entry_date: string
  voucher: string | null
}

interface RefundCreditNoteDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  creditNote: InvoiceWithRelations
  /** What the customer has tillgodo (planCreditNoteRefund), in kronor, and whether paying it settles the credit. */
  plan: { owed: number; settlesCredit: boolean }
  onSuccess: () => void
  /** The refund was on the credit note already, and the page does not show it yet. */
  onAlreadyRecorded: () => void
}

/**
 * "Registrera återbetalning" on a kreditfaktura (follow-up of crm#1435): the
 * day the money left and the account it left from. Books Dr 1510 / Cr that
 * account for the whole amount owed through the mark-paid door, which
 * records the refund on the credit note. When the credit note's verifikat
 * booked the öresavrundning, the amount is what 1510 carries for the credit
 * (refundLedgerAmount), the figure the door refunds.
 */
export default function RefundCreditNoteDialog({
  open,
  onOpenChange,
  creditNote,
  plan,
  onSuccess,
  onAlreadyRecorded,
}: RefundCreditNoteDialogProps) {
  const t = useTranslations('credit_note_refund_dialog')
  const { company } = useCompany()
  const [bookedOre, setBookedOre] = useState<number | null>(null)
  const [oreReadFailed, setOreReadFailed] = useState(false)
  const { cashAccounts } = useCashAccounts({ enabledOnly: true })
  const [refundDate, setRefundDate] = useState(() => todayIsoStockholm())
  const [cashAccountId, setCashAccountId] = useState<string>('')
  const [booked, setBooked] = useState<BookedCandidate[] | null>(null)
  // The refund the credit note holds already, asked about in this dialog's
  // place, and what the person has answered so far: both questions can come.
  const [recorded, setRecorded] = useState<PaymentOnFile | null>(null)
  const [answered, setAnswered] = useState<PaymentAnswers>({})
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [failure, setFailure] = useDialogFailure(open)

  // The account the customer paid to first (the credit note keeps the
  // original's payee), then the primary account.
  useEffect(() => {
    if (!open || cashAccountId || cashAccounts.length === 0) return
    const preferred =
      cashAccounts.find((a) => a.id === creditNote.payment_cash_account_id) ??
      cashAccounts.find((a) => a.is_primary) ??
      cashAccounts[0]
    setCashAccountId(preferred.id)
  }, [open, cashAccountId, cashAccounts, creditNote.payment_cash_account_id])

  useEffect(() => {
    if (open) return
    setBooked(null)
    setRecorded(null)
  }, [open])

  // The öresavrundning the credit note's own verifikat booked: the door
  // refunds what 1510 carries, so the rows shown and sent are that figure.
  // Until it is read no amount is shown or sent; a failed read says so and
  // keeps the dialog from booking, since guessing 0 would quote the wrong
  // figure for a rounded credit note.
  useEffect(() => {
    if (!open || !company?.id) return
    let cancelled = false
    setBookedOre(null)
    setOreReadFailed(false)
    readCreditNoteBookedOre(createClient(), company.id, creditNote).then(
      (ore) => {
        if (!cancelled) setBookedOre(ore)
      },
      () => {
        if (!cancelled) setOreReadFailed(true)
      },
    )
    return () => {
      cancelled = true
    }
  }, [open, company?.id, creditNote])

  const owed = bookedOre === null ? null : refundLedgerAmount(plan, bookedOre)

  const account = useMemo(() => cashAccounts.find((a) => a.id === cashAccountId) ?? null, [cashAccounts, cashAccountId])

  const submit = async (answers: PaymentAnswers) => {
    setFailure(null)
    if (!account || owed === null) return
    setIsSubmitting(true)
    setAnswered(answers)
    try {
      const response = await fetch(`/api/invoices/${creditNote.id}/mark-paid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          payment_date: refundDate,
          lines: [
            { account_number: RECEIVABLE_ACCOUNT, debit_amount: owed, credit_amount: 0 },
            { account_number: account.ledger_account, debit_amount: 0, credit_amount: owed },
          ],
          ...answers,
        }),
      })
      if (!response.ok) {
        const data = await response.json().catch(() => null)
        const error = (data as { error?: { code?: string; details?: { candidates?: BookedCandidate[] } } } | null)?.error
        if (error?.code === 'CREDIT_NOTE_REFUND_LIKELY_BOOKED') {
          setBooked(error.details?.candidates ?? [])
          setRecorded(null)
          return
        }
        const onFile = paymentOnFile(data)
        if (onFile) {
          setRecorded(onFile)
          return
        }
        setFailure(`${t('failed_title')}: ${getErrorMessage(data, { context: 'invoice', statusCode: response.status })}`)
        return
      }
      onOpenChange(false)
      onSuccess()
    } catch (error) {
      setFailure(`${t('failed_title')}: ${getErrorMessage(error, { context: 'invoice' })}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <>
    <Dialog open={open && !recorded} onOpenChange={onOpenChange}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>
            {/* data-ph-mask: the credit note number is user data */}
            {t('title')}
            {creditNote.invoice_number ? <span data-ph-mask="">{` ${creditNote.invoice_number}`}</span> : null}
          </DialogTitle>
          <DialogDescription>
            {owed === null ? null : t('description', { amount: formatCurrency(owed, 'SEK') })}
          </DialogDescription>
        </DialogHeader>

        {booked ? (
          <AttnLine>
            {t('likely_booked', {
              vouchers: booked.map((c) => c.voucher ?? c.entry_date).join(', '),
            })}
          </AttnLine>
        ) : oreReadFailed ? (
          <AttnLine>{t('ore_read_failed')}</AttnLine>
        ) : (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="refund-date">{t('date_label')}</Label>
              <Input
                id="refund-date"
                type="date"
                value={refundDate}
                max={todayIsoStockholm()}
                onChange={(e) => setRefundDate(e.target.value)}
                className="w-full sm:w-48"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="refund-account">{t('account_label')}</Label>
              <Select value={cashAccountId} onValueChange={setCashAccountId}>
                <SelectTrigger id="refund-account">
                  <SelectValue placeholder={t('account_placeholder')} />
                </SelectTrigger>
                <SelectContent>
                  {cashAccounts.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.ledger_account}
                      {cashAccountBankName(a) ? ` · ${cashAccountBankName(a)}` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {account && owed !== null && (
              <div className="rounded-lg bg-secondary/40 px-4 py-3 text-sm bg-control shadow-raised">
                <div className="flex justify-between gap-4">
                  <span>{t('line_debit', { account: RECEIVABLE_ACCOUNT })}</span>
                  <span className="tabular-nums">{formatCurrency(owed, 'SEK')}</span>
                </div>
                <div className="flex justify-between gap-4">
                  <span>{t('line_credit', { account: account.ledger_account })}</span>
                  <span className="tabular-nums">{formatCurrency(owed, 'SEK')}</span>
                </div>
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          {failure ? (
            <DialogFailure>{failure}</DialogFailure>
          ) : owed !== null && owed > 0 ? (
            <DialogConsequence>{t('consequence', { amount: formatCurrency(owed, 'SEK') })}</DialogConsequence>
          ) : null}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isSubmitting}>
            {t('cancel')}
          </Button>
          <Button
            onClick={() => submit(booked ? { ...answered, force: true } : {})}
            disabled={!account || !refundDate || owed === null || owed <= 0}
            loading={isSubmitting}
          >
            {booked ? t('book_anyway') : t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <RecordedPaymentDialog
      payment={open ? recorded : null}
      busy={isSubmitting}
      failure={failure}
      onSame={() => {
        onOpenChange(false)
        onAlreadyRecorded()
      }}
      onAnother={() => recorded && void submit({ ...answered, expected_journal_entry_id: recorded.journal_entry_id })}
    />
    </>
  )
}
