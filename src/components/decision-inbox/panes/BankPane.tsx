'use client'

import { useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useAffarContext } from '@/components/inkorg/use-affar-context'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { bookingScreenHref } from '@/lib/bookkeeping/booking-screen'
import {
  bankRowMatchHref,
  suggestedJournalEntryId,
  toBookScreenSubject,
  type ToBookDoor,
  type ToBookRow,
  type ToBookSuggestion,
} from '@/lib/bookkeeping/to-book'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { PaneContext } from '../pane-context'
import { PaneActions, PaneHead } from '../pane-parts'

// "Det här vet vi" reads its facts after the row: never in the first view's bundle.
const WhatWeKnow = dynamic(() => import('@/components/inkorg/WhatWeKnow').then((mod) => mod.WhatWeKnow), { ssr: false })
const MatchVoucherDialog = dynamic(() => import('@/components/transactions/MatchVoucherDialog').then((mod) => mod.MatchVoucherDialog))
const ReadyMatchesDialog = dynamic(() => import('@/components/bookkeeping/ReadyMatchesDialog').then((mod) => mod.ReadyMatchesDialog))

/** The match the product already has for a bank row, in Att bokföra's words: the row's one chip. */
export function useSuggestionLabel(): (suggestion: ToBookSuggestion) => string {
  const tList = useTranslations('to_book_list')
  return (suggestion) => {
    switch (suggestion.kind) {
      case 'invoice':
        return suggestion.number ? tList('suggestion_invoice', { number: suggestion.number }) : tList('suggestion_invoice_unnumbered')
      case 'supplier_invoice':
        return suggestion.number
          ? tList('suggestion_supplier_invoice', { number: suggestion.number })
          : tList('suggestion_supplier_invoice_unnumbered')
      case 'rot_rut':
        return tList('suggestion_rot_rut')
      case 'expense_payout':
        return suggestion.name ? tList('suggestion_expense_payout', { name: suggestion.name }) : tList('suggestion_expense_payout_unnamed')
      case 'salary':
        return tList('suggestion_salary', { period: suggestion.period })
      case 'salary_to_book':
        return tList('suggestion_salary_to_book', { period: suggestion.period })
      case 'voucher':
        return tList('suggestion_voucher', { voucher: suggestion.voucher })
      case 'ledger':
        return tList('suggestion_ledger')
    }
  }
}

/**
 * A bank row, with the one step Att bokföra takes for it (toBookRowDoor):
 * Bokför on the booking screen, which returns here; Koppla where the match
 * the product has for it is confirmed (the existing-verifikat matcher here,
 * an invoice, ROT/RUT or utlägg match in Bankrader's own dialogs); a salary
 * run to book on its run. An exact match is confirmed through the
 * ready-made matches' review, one press. "Det här vet vi" from the affär's
 * bundle. Ignore is the quiet way off the list.
 */
export default function BankPane({ row, door, ctx }: { row: ToBookRow; door: Exclude<ToBookDoor, 'inbox' | 'skattekonto'>; ctx: PaneContext }) {
  const t = useTranslations('decision_inbox')
  const tGroups = useTranslations('att_gora_list')
  const tList = useTranslations('to_book_list')
  const suggestionLabel = useSuggestionLabel()
  const { cashAccounts } = useCashAccounts()
  const [matching, setMatching] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const transactionId = row.transactionId as string
  const affar = useAffarContext('transaction_id', transactionId, true)
  const readyMatch = ctx.row.exact ? (ctx.read.toBook.readyMatches.find((m) => m.transactionId === transactionId) ?? null) : null
  const account = cashAccounts.find((a) => a.id === row.cashAccountId)?.name ?? tList('payment_bank')
  const underlag =
    row.underlag === 'missing'
      ? tList('underlag_missing')
      : row.underlag === 'found'
        ? tList('underlag_found')
        : row.underlag === 'attached'
          ? tList('underlag_attached')
          : tList('underlag_document')

  const primary = readyMatch ? (
    <Button onClick={() => setConfirming(true)} disabled={!ctx.canWrite}>
      {t('match')}
    </Button>
  ) : door === 'screen' ? (
    <Button asChild>
      <Link href={bookingScreenHref(toBookScreenSubject(row), ctx.backHref)}>{t('book')}</Link>
    </Button>
  ) : door === 'match_voucher' ? (
    <Button onClick={() => setMatching(true)} disabled={!ctx.canWrite}>
      {t('match')}
    </Button>
  ) : door === 'salary_run' && row.suggestion?.kind === 'salary_to_book' ? (
    <Button asChild>
      <Link href={row.suggestion.href}>{t('book_salary')}</Link>
    </Button>
  ) : (
    <Button asChild>
      <Link href={bankRowMatchHref(transactionId)}>{t('match')}</Link>
    </Button>
  )

  return (
    <div className="space-y-6">
      <PaneHead
        name={row.name || tList('unnamed')}
        meta={[row.date ? formatDate(row.date) : null, account, underlag].filter(Boolean).join(' · ')}
        amount={row.amount != null ? formatCurrency(row.amount, row.currency ?? 'SEK') : null}
        chip={
          row.suggestion ? (
            <Badge variant="outline" data-ph-mask="">
              {suggestionLabel(row.suggestion)}
            </Badge>
          ) : null
        }
      />
      <WhatWeKnow context={affar} shows={{ view: 'purchase', bankRowShown: true }} />
      <PaneActions>
        {primary}
        {ctx.canWrite && (
          <Button variant="ghost" onClick={() => void ctx.rowActions.ignore(row)}>
            {tGroups('ignore')}
          </Button>
        )}
      </PaneActions>

      {matching && row.date && row.amount != null && (
        <MatchVoucherDialog
          open
          onOpenChange={(open) => {
            if (!open) setMatching(false)
          }}
          transaction={{
            id: transactionId,
            date: row.date,
            amount: row.amount,
            currency: row.currency,
            description: row.name,
            cash_account_id: row.cashAccountId,
          }}
          onLinked={() => {
            setMatching(false)
            void ctx.handled('bank')
          }}
          preferredJournalEntryId={suggestedJournalEntryId(row)}
          preferredNote={
            row.suggestion?.kind === 'salary'
              ? tList('match_note_salary', { period: row.suggestion.period })
              : row.suggestion?.kind === 'voucher'
                ? tList('match_note_voucher')
                : null
          }
        />
      )}
      {confirming && readyMatch && (
        <ReadyMatchesDialog
          matches={[readyMatch]}
          onOpenChange={(open) => {
            if (!open) setConfirming(false)
          }}
          onMatched={() => void ctx.handled('bank')}
        />
      )}
    </div>
  )
}
