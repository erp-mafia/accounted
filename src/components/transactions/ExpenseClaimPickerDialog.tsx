'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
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
import { Label } from '@/components/ui/label'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { formatCurrency, formatDate } from '@/lib/utils'
import { roundOre } from '@/lib/money'
import { expenseClaimantKey, groupExpenseClaimsByPerson } from '@/lib/expenses/expense-payout-candidates'
import { bankPaymentLetsBankRowPay, type ClaimBankPayment } from '@/lib/salary/expense-claim-bank-payment'
import type { AnswerWarning } from '@/components/common/outcome-toast'
import { bookedDuplicateOf } from '@/lib/transactions/booked-duplicate-answer'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'
import type { ExpensePayoutDue } from '@/lib/worklist/types'
import type { TransactionWithInvoice } from './transaction-types'

interface ClaimRow {
  id: string
  employee_id: string | null
  claimant_name: string
  liability_account: string
  amount_sek: number | string
  expense_date: string
  description: string
  /** Registered, on no payslip and in no bank payment: the server's answer (lib/salary/expense-claim-payout-state.ts). */
  awaits_payout: boolean
  /** The bank payment that holds the claim, while it is in one. */
  bank_payment?: ClaimBankPayment | null
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  transaction: TransactionWithInvoice | null
  onMatched: (transactionId: string, journalEntryId: string, personKey: string, warnings?: AnswerWarning[]) => void
  /** A verifikat already seems to book the transfer: the page asks about it. */
  onPossibleDuplicate: (transactionId: string, claims: { ids: string[]; personKey: string }, candidate: BookedDuplicateCandidate) => void
}

/**
 * Manual "Matcha mot utlägg": for an outflow that the exact-amount suggestion
 * did not pair (two receipts of three were paid, or the amount covers a
 * subset), the user picks the person and the receipts the transfer covers.
 * The sum must equal the transfer to the öre: the same RPC as the one-click
 * path books it, so a partial receipt can never be marked paid.
 */
export default function ExpenseClaimPickerDialog({ open, onOpenChange, transaction, onMatched, onPossibleDuplicate }: Props) {
  const t = useTranslations('tx_expense_claim_picker')
  const [claims, setClaims] = useState<ClaimRow[]>([])
  const [loading, setLoading] = useState(false)
  // The claims could not be read: said in place of them (never "no open
  // claims"), with "Försök igen".
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [personKey, setPersonKey] = useState<string>('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [submitting, setSubmitting] = useState(false)
  const [failure, setFailure] = useDialogFailure(open)

  const transferOre = transaction ? Math.round(Math.abs(transaction.amount) * 100) : 0
  const transactionId = transaction?.id ?? null

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setSelected(new Set())
    fetch('/api/expense-claims?status=registered')
      .then((res) => {
        if (!res.ok) throw new Error(String(res.status))
        return res.json()
      })
      .then((json) => {
        if (cancelled) return
        setLoadFailed(false)
        // A claim on a salary run is repaid with that salary: it is no
        // transfer to match, and the booking would refuse it. A claim a bank
        // payment holds is offered for that payment's own debit alone, once
        // the bank has executed it (a debit its booking could not book by
        // itself), and only with the payment's other claims.
        const rows = ((json?.data ?? []) as ClaimRow[]).filter(
          (r) =>
            r.liability_account !== '2018' &&
            (r.awaits_payout || (r.bank_payment != null && bankPaymentLetsBankRowPay(r.bank_payment, transactionId))),
        )
        setClaims(rows)
        const people = groupExpenseClaimsByPerson(rows)
        // Preselect the person (and all their receipts) when one person's
        // total equals the transfer; otherwise the first person, nothing ticked.
        const exact = people.find((p) => Math.round(p.total_sek * 100) === transferOre)
        const first = exact ?? people[0]
        setPersonKey(first?.key ?? '')
        setSelected(new Set(exact ? exact.claim_ids : []))
      })
      .catch(() => {
        if (!cancelled) {
          setClaims([])
          setLoadFailed(true)
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, transferOre, transactionId, attempt])

  const people: ExpensePayoutDue[] = useMemo(() => groupExpenseClaimsByPerson(claims), [claims])
  const personClaims = useMemo(
    () =>
      claims
        .filter((c) => expenseClaimantKey(c) === personKey)
        .sort((a, b) => a.expense_date.localeCompare(b.expense_date)),
    [claims, personKey],
  )
  const selectedOre = personClaims
    .filter((c) => selected.has(c.id))
    .reduce((sum, c) => sum + Math.round((Number(c.amount_sek) || 0) * 100), 0)
  const diff = roundOre((selectedOre - transferOre) / 100)
  // A bank payment's claims are booked all together or not at all, and with
  // no claim beside them (bankPaymentLetsBankRowPay, the booking's own rule).
  const selectedIds = [...selected]
  const paymentsAgree = claims.every(
    (c) => !selected.has(c.id) || !c.bank_payment || bankPaymentLetsBankRowPay(c.bank_payment, transactionId, selectedIds),
  )
  const canConfirm = !submitting && !loading && selected.size > 0 && selectedOre === transferOre && paymentsAgree

  // A claim a bank payment holds is ticked and unticked with the payment's other claims.
  const toggle = (id: string, checked: boolean) => {
    const group = claims.find((c) => c.id === id)?.bank_payment?.claim_ids ?? [id]
    setSelected((prev) => {
      const next = new Set(prev)
      for (const member of group.includes(id) ? group : [id]) {
        if (checked) next.add(member)
        else next.delete(member)
      }
      return next
    })
  }

  const handleConfirm = async () => {
    setFailure(null)
    if (!transaction || !canConfirm) return
    setSubmitting(true)
    try {
      const res = await fetch(`/api/transactions/${transaction.id}/match-expense-payout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ claim_ids: [...selected] }),
      })
      const result = await res.json().catch(() => ({}))
      const duplicate = bookedDuplicateOf(result)
      if (duplicate) {
        onPossibleDuplicate(transaction.id, { ids: [...selected], personKey }, duplicate)
        return
      }
      if (!res.ok) {
        setFailure(`${t('failed_title')}: ${getErrorMessage(result, { context: 'transaction', statusCode: res.status })}`)
        return
      }
      onMatched(transaction.id, result.journal_entry_id, personKey, result.warnings)
    } catch (error) {
      setFailure(`${t('failed_title')}: ${getErrorMessage(error, { context: 'transaction' })}`)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        {loading ? (
          <LateReveal className="space-y-2 py-2">
            <Skeleton className="h-4 w-1/3" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </LateReveal>
        ) : loadFailed ? (
          <LoadError onRetry={() => setAttempt((n) => n + 1)} />
        ) : people.length === 0 ? (
          <EmptyState title={t('no_claims')} />
        ) : (
          <div className="space-y-4">
            {people.length > 1 && (
              <div className="space-y-1.5">
                <Label>{t('person_label')}</Label>
                <Select
                  value={personKey}
                  onValueChange={(next) => {
                    setPersonKey(next)
                    setSelected(new Set())
                  }}
                >
                  <SelectTrigger className="h-9 text-[13px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {people.map((p) => (
                      <SelectItem key={p.key} value={p.key}>
                        {p.claimant_name} · {formatCurrency(p.total_sek)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="rounded-lg bg-control shadow-raised">
              {personClaims.map((c) => (
                <label
                  key={c.id}
                  className="flex cursor-pointer items-center gap-3 border-b-hairline px-3 py-2.5 text-[13px] last:border-b-0 hover:bg-secondary/35"
                >
                  <Checkbox
                    checked={selected.has(c.id)}
                    onCheckedChange={(checked) => toggle(c.id, checked === true)}
                    disabled={submitting}
                  />
                  <span className="w-[86px] shrink-0 tabular-nums text-muted-foreground">{formatDate(c.expense_date)}</span>
                  <span className="min-w-0 flex-1 truncate">{c.description}</span>
                  <span className="shrink-0 tabular-nums">{formatCurrency(Number(c.amount_sek))}</span>
                </label>
              ))}
            </div>

            <div className="flex items-baseline justify-between text-xs text-muted-foreground tabular-nums">
              <span>{t('selected_sum', { amount: formatCurrency(selectedOre / 100) })}</span>
              <span>{t('transfer_sum', { amount: formatCurrency(transferOre / 100) })}</span>
            </div>
            {selected.size > 0 && diff !== 0 && (
              <p className="text-xs text-attn tabular-nums">{t('diff', { amount: formatCurrency(diff) })}</p>
            )}
          </div>
        )}

        <DialogFooter>
          {failure ? (
            <DialogFailure>{failure}</DialogFailure>
          ) : selected.size > 0 ? (
            <DialogConsequence>{t('confirm_consequence', { count: selected.size })}</DialogConsequence>
          ) : null}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting}>
            {t('cancel')}
          </Button>
          <Button onClick={handleConfirm} disabled={!canConfirm} loading={submitting}>
            {t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
