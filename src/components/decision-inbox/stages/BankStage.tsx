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
import { bankRowBookHref, bookingScreenHref } from '@/lib/bookkeeping/booking-screen'
import { formatAccountWithName } from '@/lib/bookkeeping/client-account-names'
import type { AffarContext } from '@/lib/operations/affar-context'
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
import {
  DocumentSheet,
  PaneHead,
  RecordLine,
  RecordSheet,
  STAGE_ACTION_WIDTH,
  StageActions,
  StageEvidence,
  StageLink,
  StageLinks,
  StageQuestion,
} from '../stage-parts'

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

/** A label of the list inside a sentence: "Faktura 1042" reads "faktura 1042", "ROT/RUT-utbetalning" stays. */
function inSentence(label: string): string {
  return label.length > 1 && label[1] === label[1].toLowerCase() ? label[0].toLowerCase() + label.slice(1) : label
}

/** The account the affär's bundle names for the row: as last time, else the one the company's saved facts name. */
function steeredAccount(affar: AffarContext | null): string | null {
  if (!affar) return null
  const lastTime = affar.how_you_book.status === 'ok' ? (affar.how_you_book.as_last_time?.account ?? null) : null
  if (lastTime) return lastTime
  return affar.saved_facts.status === 'ok' ? (affar.saved_facts.saved_account?.account ?? null) : null
}

/**
 * A bank row on the desk. On the left its underlag: the document on the row,
 * the receipt found for it in Inkommande, or, while there is none, the row
 * itself and the place to drop the file (attached through the Inkorg's own
 * door). On the right the one step Att bokföra takes for it (toBookRowDoor),
 * named for its outcome: Bokför on the account the books name for it (the
 * booking screen opens with it picked, and returns here); Koppla to the match
 * the product has for it (the existing-verifikat matcher, the ready-made
 * review for an exact match, Bankrader's own dialogs for an invoice, ROT/RUT
 * or utlägg); a salary run to book on its run. Under it the quiet ways to
 * change course: another account, another match, book it instead, not to
 * be booked at all. Then "Det här vet vi".
 */
export default function BankStage({ row, door, ctx }: { row: ToBookRow; door: Exclude<ToBookDoor, 'inbox' | 'skattekonto'>; ctx: StageContext }) {
  const t = useTranslations('decision_inbox')
  const tList = useTranslations('to_book_list')
  const suggestionLabel = useSuggestionLabel()
  const { cashAccounts } = useCashAccounts()
  // The existing-verifikat matcher: on the match the product has, or with nothing picked.
  const [matching, setMatching] = useState<'suggested' | 'other' | null>(null)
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

  // The match named inside a sentence: a verifikat by its number, anything else as the list names it.
  const what = !row.suggestion || row.suggestion.kind === 'ledger' ? t('a_voucher') : row.suggestion.kind === 'voucher' ? row.suggestion.voucher : inSentence(suggestionLabel(row.suggestion))
  const matchesSomething = readyMatch !== null || door === 'match_voucher' || door === 'bank_rows'
  const question = matchesSomething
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

  // Where the row steers: the account the books name for it, picked on the booking screen.
  const steered = door === 'screen' ? steeredAccount(affar) : null
  const screen = (picked: string | null) => {
    const subject = toBookScreenSubject(row)
    return bookingScreenHref(subject.kind === 'transaction' ? { ...subject, account: picked } : subject, ctx.backHref)
  }
  const primary = readyMatch ? (
    <Button className={STAGE_ACTION_WIDTH} onClick={() => setConfirming(true)} disabled={!ctx.canWrite}>
      {t('match_to', { what })}
    </Button>
  ) : door === 'screen' ? (
    <Button asChild className={STAGE_ACTION_WIDTH}>
      <Link href={screen(steered)}>{steered ? t('book_on', { account: formatAccountWithName(steered) }) : t('book_payment')}</Link>
    </Button>
  ) : door === 'match_voucher' ? (
    <Button className={STAGE_ACTION_WIDTH} onClick={() => setMatching('suggested')} disabled={!ctx.canWrite}>
      {t('match_to', { what })}
    </Button>
  ) : door === 'salary_run' && row.suggestion?.kind === 'salary_to_book' ? (
    <Button asChild className={STAGE_ACTION_WIDTH}>
      <Link href={row.suggestion.href}>{t('book_salary_period', { period: row.suggestion.period })}</Link>
    </Button>
  ) : (
    <Button asChild className={STAGE_ACTION_WIDTH}>
      <Link href={bankRowMatchHref(transactionId)}>{t('match_to', { what })}</Link>
    </Button>
  )

  // The quiet ways to change course, at most four.
  const notBooked = ctx.canWrite && <StageLink onClick={() => void ctx.rowActions.ignore(row)}>{t('not_booked')}</StageLink>
  const links =
    door === 'screen' ? (
      <>
        {steered && <StageLink href={screen(null)}>{t('change_account')}</StageLink>}
        {ctx.canWrite && <StageLink onClick={() => setMatching('other')}>{t('link_existing')}</StageLink>}
        {notBooked}
      </>
    ) : door === 'match_voucher' && !readyMatch ? (
      <>
        {ctx.canWrite && (
          <StageLink onClick={() => setMatching('other')}>{row.suggestion?.kind === 'voucher' ? t('match_other', { what }) : t('match_pick_other')}</StageLink>
        )}
        <StageLink href={screen(null)}>{t('book_instead')}</StageLink>
        {notBooked}
      </>
    ) : door === 'salary_run' ? (
      <>
        {ctx.canWrite && <StageLink onClick={() => setMatching('other')}>{t('link_existing')}</StageLink>}
        {notBooked}
      </>
    ) : (
      <>
        <StageLink href={bankRowBookHref(transactionId, false)}>{t('match_other_bank', { what })}</StageLink>
        {notBooked}
      </>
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
        <StageActions>{primary}</StageActions>
        <StageLinks>{links}</StageLinks>
      </StageQuestion>
      <WhatWeKnow context={affar} shows={{ view: 'purchase', bankRowShown: true }} />

      {matching && row.date && row.amount != null && (
        <MatchVoucherDialog
          open
          onOpenChange={(open) => {
            if (!open) setMatching(null)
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
            setMatching(null)
            void ctx.handled('bank')
          }}
          preferredJournalEntryId={matching === 'suggested' ? suggestedJournalEntryId(row) : null}
          preferredNote={
            matching !== 'suggested'
              ? null
              : row.suggestion?.kind === 'salary'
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
