'use client'

import { useCallback, useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { FocusDesk, UnderlagDropSheet, useUnderlagDrop } from '@/components/inkorg/FocusDesk'
import { useAffarContext } from '@/components/inkorg/use-affar-context'
import { useAttachUnderlag } from '@/components/inkorg/use-attach-underlag'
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
import type { StageContext } from '../stage-context'
import { DocumentSheet, PaneHead, RecordLine, RecordSheet, STAGE_ACTION_WIDTH, StageActions, StageEvidence, StageQuestion } from '../stage-parts'

// "Det här vet vi" reads its facts after the row: never in the first view's bundle.
const WhatWeKnow = dynamic(() => import('@/components/inkorg/WhatWeKnow').then((mod) => mod.WhatWeKnow), { ssr: false })
const MatchVoucherDialog = dynamic(() => import('@/components/transactions/MatchVoucherDialog').then((mod) => mod.MatchVoucherDialog))
const ReadyMatchesDialog = dynamic(() => import('@/components/bookkeeping/ReadyMatchesDialog').then((mod) => mod.ReadyMatchesDialog))

/** The match the product already has for a bank row, in Att bokföra's words. */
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
 * A bank row on the desk. On the left its underlag: the document on the row,
 * the receipt found for it in Inkommande, or, while there is none, the row
 * itself and the place to drop the file (attached through the Inkorg's own
 * door). On the right the one step Att bokföra takes for it
 * (toBookRowDoor): Bokför on the booking screen, which returns here; Koppla
 * where the match the product has for it is confirmed (the existing-verifikat
 * matcher, the ready-made review for an exact match, Bankrader's own dialogs
 * for an invoice, ROT/RUT or utlägg); a salary run to book on its run. Then
 * "Det här vet vi". Ignore is the quiet way off the list.
 */
export default function BankStage({ row, door, ctx }: { row: ToBookRow; door: Exclude<ToBookDoor, 'inbox' | 'skattekonto'>; ctx: StageContext }) {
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
  const amount = row.amount != null ? formatCurrency(row.amount, row.currency ?? 'SEK') : null
  const name = row.name || tList('unnamed')

  // The row's underlag: the document on it, else the receipt found for it, else none yet.
  const attachedId = row.underlag === 'attached' ? (ctx.read.toBook.bankRows.find((b) => b.id === transactionId)?.document_id ?? null) : null
  const foundId = row.underlag === 'found' && row.inboxItemId ? (ctx.items.get(row.inboxItemId)?.document_id ?? null) : null
  const documentId = attachedId ?? foundId
  const { handled } = ctx
  const attached = useCallback(async () => handled('bank'), [handled])
  const { attach, busyId } = useAttachUnderlag({ onAttached: attached, onReleased: attached, onFiled: attached })
  const busy = busyId === transactionId
  const drop = useUnderlagDrop({ busy, canWrite: ctx.canWrite, onFiles: (files) => void attach(transactionId, files) })

  const sheet = documentId ? (
    <DocumentSheet documentId={documentId} />
  ) : (
    <>
      {drop.input}
      <RecordSheet label={t('record_bank')} missing={t('record_missing_underlag')}>
        <RecordLine label={t('record_date')} value={row.date ? formatDate(row.date) : ''} />
        <RecordLine label={t('record_account')} value={account} />
        <RecordLine label={t('record_text')} value={name} />
        <RecordLine label={t('record_amount')} value={amount} strong />
      </RecordSheet>
      <UnderlagDropSheet drop={drop} busy={busy} canWrite={ctx.canWrite} caption={[amount, row.date ? formatDate(row.date) : null].filter(Boolean).join(' · ')} className="lg:w-[30rem]" />
    </>
  )

  const what = row.suggestion ? suggestionLabel(row.suggestion) : ''
  const question =
    readyMatch || door === 'match_voucher' || door === 'bank_rows'
      ? t('q_match', { what })
      : door === 'salary_run' && row.suggestion?.kind === 'salary_to_book'
        ? t('q_salary', { period: row.suggestion.period })
        : t('q_book')
  const evidence =
    readyMatch || door === 'match_voucher'
      ? t('ev_match_voucher')
      : door === 'bank_rows'
        ? t('ev_match_invoice')
        : door === 'salary_run'
          ? t('ev_salary')
          : row.underlag === 'found'
            ? t('ev_book_found')
            : row.underlag === 'attached'
              ? t('ev_book_attached')
              : t('ev_book_missing')

  const primary = readyMatch ? (
    <Button className={STAGE_ACTION_WIDTH} onClick={() => setConfirming(true)} disabled={!ctx.canWrite}>
      {t('match')}
    </Button>
  ) : door === 'screen' ? (
    <Button asChild className={STAGE_ACTION_WIDTH}>
      <Link href={bookingScreenHref(toBookScreenSubject(row), ctx.backHref)}>{t('book')}</Link>
    </Button>
  ) : door === 'match_voucher' ? (
    <Button className={STAGE_ACTION_WIDTH} onClick={() => setMatching(true)} disabled={!ctx.canWrite}>
      {t('match')}
    </Button>
  ) : door === 'salary_run' && row.suggestion?.kind === 'salary_to_book' ? (
    <Button asChild className={STAGE_ACTION_WIDTH}>
      <Link href={row.suggestion.href}>{t('book_salary')}</Link>
    </Button>
  ) : (
    <Button asChild className={STAGE_ACTION_WIDTH}>
      <Link href={bankRowMatchHref(transactionId)}>{t('match')}</Link>
    </Button>
  )

  return (
    <FocusDesk sheet={sheet} {...(documentId ? {} : drop.dropHandlers)}>
      <PaneHead
        name={name}
        meta={[row.date ? formatDate(row.date) : null, account].filter(Boolean).join(' · ')}
        amount={amount}
        chip={
          row.suggestion ? (
            <Badge variant="outline" data-ph-mask="">
              {suggestionLabel(row.suggestion)}
            </Badge>
          ) : null
        }
      />
      <StageQuestion id={ctx.row.key} question={question} evidence={<StageEvidence>{evidence}</StageEvidence>}>
        <StageActions>
          {primary}
          {ctx.canWrite && (
            <Button variant="ghost" className={STAGE_ACTION_WIDTH} onClick={() => void ctx.rowActions.ignore(row)}>
              {tGroups('ignore')}
            </Button>
          )}
        </StageActions>
      </StageQuestion>
      <WhatWeKnow context={affar} shows={{ view: 'purchase', bankRowShown: true }} />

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
    </FocusDesk>
  )
}
