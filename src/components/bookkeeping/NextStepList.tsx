'use client'

import { useMemo, useState, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { HOVER_REVEAL_CLASS, LIST_BLEED_CLASS, QUIET_LINK_CLASS, RowSelectCheckbox, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { ChevronRightIcon } from '@/components/icons'
import { inboxFocusHref } from '@/components/dashboard/StepItems'
import { usePreviousSystemRowsNotice } from '@/components/transactions/PreviousSystemRowsNotice'
import { removeInboxItems } from '@/components/inkorg/remove-items-client'
import { useUndoRemoval } from '@/components/inkorg/use-undo-removal'
import { INKORG_HREF, LEGACY_INBOX_HREF } from '@/lib/inkorg/flag'
import { offersRemoval } from '@/lib/inkorg/decision'
import { creditLinkNumber } from '@/lib/inkorg/sorted-line'
import { removalCanBePutBack } from '@/lib/documents/inbox-item-state'
import { removalUndoSentence, summariseRemovals } from '@/lib/inkorg/remove-items'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { IGNORED_ROWS_HREF } from '@/lib/transactions/history-filter'
import { bookingScreenHref } from '@/lib/bookkeeping/booking-screen'
import {
  bankRowMatchHref,
  suggestedJournalEntryId,
  toBookAmountLabel,
  toBookIsMoneyIn,
  toBookRowDoor,
  toBookScreenSubject,
  toBookShowsPaymentColumn,
  TO_BOOK_PATH,
  type ToBookRow,
  type ToBookSuggestion,
} from '@/lib/bookkeeping/to-book'
import { exactTransactionIds, type NextStepPlace, type NextStepRow } from '@/lib/worklist/next-step-list'
import type { ReadyMatch } from '@/lib/transactions/ready-matches'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import type { SkattekontoTransactionWithSuggestion } from '@/types/skatteverket'
import type { MatchVoucherRow } from '@/components/transactions/MatchVoucherDialog'
import { cn, formatDate } from '@/lib/utils'
import { PROPOSALS_READ, useNextStepRows } from './use-next-step-rows'

// The dialogs Att bokföra opens its rows in, loaded when one is opened.
const SkattekontoBookDialog = dynamic(() => import('@/components/skattekonto/SkattekontoBookDialog'))
const SkattekontoMatchDialog = dynamic(() =>
  import('@/components/skattekonto/SkattekontoMatchDialog').then((module) => module.SkattekontoMatchDialog),
)
const MatchVoucherDialog = dynamic(() =>
  import('@/components/transactions/MatchVoucherDialog').then((module) => module.MatchVoucherDialog),
)
const ReadyMatchesDialog = dynamic(() => import('./ReadyMatchesDialog').then((module) => module.ReadyMatchesDialog))

/** A group's heading, as Hem draws its groups: a 12px label over a hairline, the count beside it. */
const BAND_CLASS = 'border-b-hairline px-2 pb-1.5 pt-4 text-left align-bottom text-xs font-medium text-muted-foreground'

/** The table's columns: Datum, Vad, Betalning (when shown), Underlag, Belopp, the chevron. */
function columnCount(showPayment: boolean): number {
  return showPayment ? 6 : 5
}

/**
 * Att bokföra as one list of what needs the person (behind
 * ATT_GORA_LIST_COMPANY_IDS): every affär that waits, one row each, grouped
 * by its next step (lib/worklist/next-step-list.ts), with what only waits
 * folded at the foot as På väg. The rows are Att bokföra's rows, drawn as
 * Att bokföra draws them, and each opens where its work is done today: a
 * bank row on the booking screen or where its match is confirmed, a document
 * in the Inkorg, a question in Frågor, a proposal in Att godkänna, a supplier
 * invoice on its page. A bank row can be ignored and a document taken out of
 * the Inkorg from its row, through the doors Bankrader and the Inkorg use.
 *
 * The exact matches under Koppla are ticked; "Koppla alla N" opens the
 * ready-made matches' review with the ticked ones, where one press confirms
 * them through the single-row doors (ReadyMatchesDialog). Nothing is
 * confirmed without that press.
 */
export function NextStepList({ inkorgV2Enabled, questionsEnabled }: { inkorgV2Enabled: boolean; questionsEnabled: boolean }) {
  const t = useTranslations('att_gora_list')
  const tList = useTranslations('to_book_list')
  const tInkorg = useTranslations('inkorg')
  const tSupplier = useTranslations('supplier_invoices')
  const locale = useLocale() as ErrorLocale
  const router = useRouter()
  const { toast } = useToast()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const { canWrite } = useCanWrite()
  const { cashAccounts } = useCashAccounts()
  const { list, toBook, proposalCount, loading, failed, retry } = useNextStepRows({ questionsEnabled })
  const inboxBase = inkorgV2Enabled ? INKORG_HREF : LEGACY_INBOX_HREF
  const items = useMemo(() => new Map(toBook.inboxItems.map((item) => [item.id, item])), [toBook.inboxItems])

  // The exact matches are ticked until the person unticks one.
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set())
  const exact = useMemo(() => exactTransactionIds(list), [list])
  const ticked = exact.filter((id) => !unticked.has(id))
  const toggleExact = (id: string, on: boolean) =>
    setUnticked((prev) => {
      const next = new Set(prev)
      if (on) next.delete(id)
      else next.add(id)
      return next
    })
  const [reviewing, setReviewing] = useState<readonly ReadyMatch[] | null>(null)
  const pressExact = () => {
    const chosen = new Set(ticked)
    setReviewing(toBook.readyMatches.filter((m) => chosen.has(m.transactionId)))
  }

  // Bank rows from before the imported books end: the line and the confirm Att
  // bokföra and Bankrader show, the page's one attention line. Not asked while
  // the exact matches are there to confirm, as on Att bokföra.
  const bankRowCount = useMemo(() => toBook.rows.filter((r) => r.kind === 'bank').length, [toBook.rows])
  const previousSystemNotice = usePreviousSystemRowsNotice({
    openRowCount: (canWrite && exact.length > 0) || toBook.readyPending ? 0 : bankRowCount,
    onMarked: () => void toBook.refreshBankRows(),
    onShowIgnored: () => router.push(IGNORED_ROWS_HREF),
  })

  const [matching, setMatching] = useState<{
    transaction: MatchVoucherRow
    preferredJournalEntryId: string | null
    note: string | null
  } | null>(null)
  const [skvBook, setSkvBook] = useState<SkattekontoTransactionWithSuggestion | null>(null)
  const [skvMatch, setSkvMatch] = useState<SkattekontoTransactionWithSuggestion | null>(null)
  const [onTheWayOpen, setOnTheWayOpen] = useState(false)

  const allRows = useMemo(() => [...list.groups.flatMap((g) => g.rows), ...list.onTheWay], [list])
  // Betalning only while the rows come from more than one source, as on Att bokföra.
  const showPayment = toBookShowsPaymentColumn(allRows.flatMap((r) => (r.subject.kind === 'to_book' ? [r.subject.row] : [])))
  const columns = columnCount(showPayment)
  const accountName = (id: string | null) => cashAccounts.find((a) => a.id === id)?.name ?? null

  const suggestionLabel = (suggestion: ToBookSuggestion): string => {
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

  /** Where an Att bokföra row opens: a link, or a dialog here (a skattekonto event, a verifikat to match). */
  const toBookDoor = (row: ToBookRow): { href: string } | { open: () => void } => {
    if (row.kind === 'skattekonto') return { open: () => setSkvBook(toBook.skattekonto.rows.find((r) => r.id === row.skattekontoId) ?? null) }
    if (row.suggestion?.kind === 'salary_to_book') return { href: row.suggestion.href }
    switch (toBookRowDoor(row)) {
      case 'match_voucher':
        return {
          open: () => {
            if (!row.transactionId || !row.date || row.amount == null) return
            const suggestion = row.suggestion
            setMatching({
              transaction: {
                id: row.transactionId,
                date: row.date,
                amount: row.amount,
                currency: row.currency,
                description: row.name,
                cash_account_id: row.cashAccountId,
              },
              preferredJournalEntryId: suggestedJournalEntryId(row),
              note:
                suggestion?.kind === 'salary'
                  ? tList('match_note_salary', { period: suggestion.period })
                  : suggestion?.kind === 'voucher'
                    ? tList('match_note_voucher')
                    : null,
            })
          },
        }
      case 'bank_rows':
        return { href: bankRowMatchHref(row.transactionId as string) }
      case 'screen':
        return { href: bookingScreenHref(toBookScreenSubject(row), TO_BOOK_PATH) }
      default:
        return { href: inboxFocusHref(inboxBase, row.inboxItemId as string, TO_BOOK_PATH) }
    }
  }

  const doorOf = (row: NextStepRow): { href: string } | { open: () => void } => {
    switch (row.subject.kind) {
      case 'to_book':
        return toBookDoor(row.subject.row)
      case 'reading':
        return { href: inboxBase }
      case 'task':
        // The letter itself, to read: a task is never one of the Inkorg's queues.
        return row.subject.documentId ? { href: `/api/documents/${row.subject.documentId}/inline` } : { href: inboxBase }
      case 'supplier_invoice':
        // Its payment already in the books: the invoice's Befintlig verifikation, that verifikat picked.
        if (row.subject.bookedVerifikat) return { href: `/supplier-invoices/${row.subject.supplierInvoiceId}?action=link` }
        return { href: `/supplier-invoices/${row.subject.supplierInvoiceId}` }
      case 'question':
        return { href: '/questions' }
      case 'proposal':
        return { href: `/pending/${row.subject.operationId}` }
    }
  }

  async function ignore(row: ToBookRow) {
    const id = row.transactionId
    if (!id) return
    await confirm(
      {
        title: t('ignore_title'),
        description: t('ignore_body', { name: row.name || tList('unnamed'), amount: toBookAmountLabel(row), date: row.date ? formatDate(row.date) : '' }),
        confirmLabel: t('ignore'),
        variant: 'warning',
      },
      async () => {
        const res = await fetch(`/api/transactions/${id}/ignore`, { method: 'POST' })
        const body = (await res.json().catch(() => null)) as { error?: unknown } | null
        if (!res.ok || body?.error) {
          toast({
            title: t('ignore_failed'),
            description: body ? getErrorMessage(body, { locale, statusCode: res.status, context: 'transaction' }) : undefined,
            variant: 'destructive',
          })
          return
        }
        void toBook.refreshBankRows()
        toast({
          title: t('ignored'),
          description: row.name || undefined,
          action: (
            <ToastAction altText={t('undo')} onClick={() => void unignore(id)}>
              {t('undo')}
            </ToastAction>
          ),
        })
      },
    )
  }

  async function unignore(id: string) {
    const res = await fetch(`/api/transactions/${id}/ignore`, { method: 'DELETE' }).catch((error: unknown) => {
      console.error('[att-gora-list] unignore failed', error)
      return null
    })
    if (!res?.ok) {
      toast({ title: t('unignore_failed'), variant: 'destructive' })
      return
    }
    void toBook.refreshBankRows()
  }

  const undoRemoval = useUndoRemoval(async () => {
    await toBook.refreshDocuments()
  })

  async function remove(inboxItemId: string) {
    const item = items.get(inboxItemId)
    const putBack = item ? removalCanBePutBack(item) : false
    const undo = removalUndoSentence(1, putBack ? 1 : 0)
    await confirm(
      {
        title: tInkorg('bulk_drop_confirm_title', { count: 1 }),
        description: tInkorg(undo.key, undo.values),
        confirmLabel: tInkorg('drop_confirm_label'),
        variant: 'destructive',
      },
      async () => {
        const answer = await removeInboxItems([inboxItemId], locale === 'en' ? 'en' : 'sv')
        const summary = summariseRemovals(answer.results, locale === 'en' ? 'en' : 'sv')
        const removed = summary.removedIds.length > 0
        const reason = [...summary.refused.map((r) => r.message), answer.failure].filter(Boolean).join(' ')
        toast({
          title: removed ? tInkorg('bulk_drop_done', { count: 1 }) : tInkorg('drop_failed'),
          description: removed ? undefined : reason || undefined,
          variant: removed ? 'default' : 'destructive',
          action: removed && putBack ? undoRemoval([inboxItemId]) : undefined,
        })
        if (removed) await toBook.refreshDocuments()
      },
    )
  }

  async function setHandled(inboxItemId: string, handled: boolean): Promise<boolean> {
    const res = await fetch(`/api/inkorg/items/${inboxItemId}/handled`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ handled }),
    }).catch((error: unknown) => {
      console.error('[att-gora-list] handled failed', error)
      return null
    })
    if (!res?.ok) {
      const body = res ? ((await res.json().catch(() => null)) as { error?: unknown } | null) : null
      toast({
        title: handled ? t('klar_failed') : t('unklar_failed'),
        description: body && res ? getErrorMessage(body, { locale, statusCode: res.status }) : undefined,
        variant: 'destructive',
      })
      return false
    }
    await toBook.refreshDocuments()
    return true
  }

  async function markHandled(row: NextStepRow) {
    if (row.subject.kind !== 'task') return
    const id = row.subject.inboxItemId
    if (!(await setHandled(id, true))) return
    toast({
      title: t('klar_done'),
      description: row.name || undefined,
      action: (
        <ToastAction altText={t('undo')} onClick={() => void setHandled(id, false)}>
          {t('undo')}
        </ToastAction>
      ),
    })
  }

  // A letter the sorter mis-sorted: back in Inkommande as the person's own decision, never a task again.
  async function returnToInbox(row: NextStepRow) {
    if (row.subject.kind !== 'task') return
    const res = await fetch(`/api/inkorg/items/${row.subject.inboxItemId}/return`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'task' }),
    }).catch((error: unknown) => {
      console.error('[att-gora-list] return to inbox failed', error)
      return null
    })
    if (!res?.ok) {
      const body = res ? ((await res.json().catch(() => null)) as { error?: unknown } | null) : null
      toast({
        title: t('to_inbox_failed'),
        description: body && res ? getErrorMessage(body, { locale, statusCode: res.status }) : undefined,
        variant: 'destructive',
      })
      return
    }
    await toBook.refreshDocuments()
    toast({ title: t('to_inbox_done'), description: row.name || undefined })
  }

  /** The row's own way off the list, where one exists today: ignore a bank row, take a document out of the Inkorg. */
  const clearOf = (row: NextStepRow): ReactNode => {
    if (!canWrite || row.subject.kind !== 'to_book') return null
    const toBookRow = row.subject.row
    if (toBookRow.kind === 'bank') {
      return (
        <Button variant="row" onClick={() => void ignore(toBookRow)} className={cn('relative z-10', HOVER_REVEAL_CLASS)}>
          {t('ignore')}
        </Button>
      )
    }
    const item = toBookRow.kind === 'document' && toBookRow.inboxItemId ? items.get(toBookRow.inboxItemId) : undefined
    if (item && offersRemoval(item)) {
      return (
        <Button
          variant="row"
          onClick={() => void remove(item.id)}
          className={cn('relative z-10', HOVER_REVEAL_CLASS)}
          aria-label={tInkorg('action_not_underlag')}
        >
          {t('remove')}
        </Button>
      )
    }
    return null
  }

  const groupLabel: Record<NextStepPlace, string> = {
    svara: t('group_svara'),
    hantera: t('group_hantera'),
    betala: t('group_betala'),
    koppla: t('group_koppla'),
    bokfor: t('group_bokfor'),
    hitta: t('group_hitta'),
    godkann: t('group_godkann'),
    pa_vag: t('group_pa_vag'),
  }

  const renderRow = (row: NextStepRow, quiet = false) => {
    const door = doorOf(row)
    const toBookRow = row.subject.kind === 'to_book' ? row.subject.row : null
    const nameClass = cn('min-w-0 truncate text-left after:absolute after:inset-0', quiet ? 'text-muted-foreground' : 'text-strong')
    // A letter to handle says so, and who it is from; every other row is named as Att bokföra names it.
    const name =
      row.subject.kind === 'task' ? (row.name ? t('hantera_row', { sender: row.name }) : t('hantera_row_unnamed')) : row.name || tList('unnamed')
    const taskFile = row.subject.kind === 'task' && row.subject.documentId
    // A credit note the sorter linked to the invoice it credits: the Kreditera it waits for, with that invoice.
    const docItem = toBookRow?.kind === 'document' && toBookRow.inboxItemId ? items.get(toBookRow.inboxItemId) : undefined
    const credit = docItem ? creditLinkNumber(docItem) : null
    const showTick = canWrite && row.exact && toBookRow?.transactionId
    return (
      <tr key={row.key} className="group relative hover:bg-secondary/35">
        <td
          className={cn(
            TD_CLASS,
            'date-figures whitespace-nowrap',
            row.overdue ? 'text-destructive' : 'text-muted-foreground',
          )}
        >
          {row.date ? formatDate(row.date) : ''}
        </td>
        <td className={cn(TD_CLASS, 'max-w-0')}>
          <div className="flex min-w-0 items-center gap-2">
            {showTick && toBookRow?.transactionId && (
              <RowSelectCheckbox
                checked={!unticked.has(toBookRow.transactionId)}
                revealed
                onCheckedChange={(on) => toggleExact(toBookRow.transactionId as string, on === true)}
                aria-label={t('exact_select_row', { name })}
                className="relative z-10 shrink-0"
              />
            )}
            {'href' in door && taskFile ? (
              <a href={door.href} target="_blank" rel="noreferrer" className={nameClass} data-ph-mask="">
                {name}
              </a>
            ) : 'href' in door ? (
              <Link href={door.href} className={nameClass} data-ph-mask="">
                {name}
              </Link>
            ) : (
              <button type="button" onClick={door.open} className={nameClass} data-ph-mask="">
                {name}
              </button>
            )}
            {/* The chip marks the exception: the match the product already has for a bank row. */}
            {toBookRow?.suggestion && (
              <Badge variant="outline" className="shrink-0" data-ph-mask="">
                {suggestionLabel(toBookRow.suggestion)}
              </Badge>
            )}
            {/* On a phone the row is Datum, Vad and Belopp: the chip waits for a wider screen. */}
            {credit && (
              <Badge variant="outline" className="hidden shrink-0 sm:inline-flex" data-ph-mask="">
                {credit.number ? t('credit_chip', { number: credit.number }) : t('credit_chip_plain')}
              </Badge>
            )}
            {/* A supplier invoice whose payment a verifikat already books: the invoice's own chip. */}
            {row.subject.kind === 'supplier_invoice' && row.subject.bookedVerifikat && (
              <Badge variant="outline" className="shrink-0 text-attn">
                {tSupplier('chip_looks_booked', { voucher: row.subject.bookedVerifikat.voucher })}
              </Badge>
            )}
            {/* A letter to handle: Öppna reads it, Klar clears it, on every screen. */}
            {row.subject.kind === 'task' ? (
              <span className="-my-1 ml-auto inline-flex shrink-0 gap-1">
                {/* On a phone the name opens the letter: Klar alone keeps the name readable. */}
                {taskFile && 'href' in door && (
                  <Button asChild variant="row" className="relative z-10 hidden sm:inline-flex">
                    <a href={door.href} target="_blank" rel="noreferrer">
                      {t('open')}
                    </a>
                  </Button>
                )}
                {/* Not a letter to handle after all: back in Inkommande (a wider screen; on a phone it opens there too). */}
                {canWrite && (
                  <Button variant="row" onClick={() => void returnToInbox(row)} className="relative z-10 hidden sm:inline-flex">
                    {t('to_inbox')}
                  </Button>
                )}
                {canWrite && (
                  <Button variant="row-primary" onClick={() => void markHandled(row)} className="relative z-10">
                    {t('klar')}
                  </Button>
                )}
              </span>
            ) : (
              /* The row's way off the list, at the end of its name on hover; on a phone it is where the row opens. */
              <span className="-my-1 ml-auto hidden shrink-0 sm:inline-flex">{clearOf(row)}</span>
            )}
          </div>
        </td>
        {showPayment && (
          <td className={cn(TD_CLASS, 'hidden whitespace-nowrap sm:table-cell')}>
            {toBookRow?.kind === 'bank' ? (
              <span className="text-foreground/80">{accountName(toBookRow.cashAccountId) ?? tList('payment_bank')}</span>
            ) : toBookRow?.kind === 'skattekonto' ? (
              <span className="text-foreground/80">{tList('payment_skattekonto')}</span>
            ) : toBookRow?.kind === 'document' ? (
              <Badge variant="secondary">{tList('payment_none')}</Badge>
            ) : null}
          </td>
        )}
        <td className={cn(TD_CLASS, 'hidden whitespace-nowrap sm:table-cell')}>
          {toBookRow &&
            (toBookRow.underlag === 'missing' ? (
              <span className="text-muted-foreground">{tList('underlag_missing')}</span>
            ) : toBookRow.underlag === 'found' ? (
              <Badge variant="outline">{tList('underlag_found')}</Badge>
            ) : (
              <span className="text-foreground/80">
                {toBookRow.underlag === 'attached'
                  ? tList('underlag_attached')
                  : toBookRow.underlag === 'skatteverket'
                    ? tList('underlag_skatteverket')
                    : tList('underlag_document')}
              </span>
            ))}
        </td>
        <td
          className={cn(
            TD_CLASS,
            'whitespace-nowrap text-right tabular-nums',
            quiet ? 'text-muted-foreground' : toBookIsMoneyIn(row.figure) ? 'text-success' : 'text-strong',
          )}
          data-ph-mask=""
        >
          {toBookAmountLabel(row.figure)}
        </td>
        <td className={cn(TD_CLASS, 'text-muted-foreground')} aria-hidden="true">
          <ChevronRightIcon className="h-4 w-4" />
        </td>
      </tr>
    )
  }

  const empty = list.groups.length === 0 && list.onTheWay.length === 0

  return (
    <div className="space-y-4">
      <PageHeader title={tList('title')} help={<HelpPopover>{t('help')}</HelpPopover>} />

      {!loading && !failed && previousSystemNotice}

      {failed ? (
        <LoadError title={t('load_error')} onRetry={() => void retry()} />
      ) : loading ? (
        <TableSkeleton rows={6} />
      ) : empty ? (
        <EmptyState tone="done" title={t('empty_title')} description={t('empty_description')} />
      ) : (
        <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
          {/* On a phone (below sm) the row is Datum, Vad and Belopp, as on Att bokföra. */}
          <table className="w-full border-collapse text-sm sm:min-w-[720px]">
            <thead>
              <tr>
                <th className={TH_CLASS}>{tList('col_date')}</th>
                <th className={cn(TH_CLASS, 'w-full')}>{tList('col_what')}</th>
                {showPayment && <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{tList('col_payment')}</th>}
                <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{tList('col_underlag')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{tList('col_amount')}</th>
                <th className={cn(TH_CLASS, 'w-8')} aria-hidden="true" />
              </tr>
            </thead>
            {list.groups.map(({ group, rows }) => (
              <tbody key={group} className="stagger-enter" aria-labelledby={`next-step-${group}`}>
                <tr>
                  <th id={`next-step-${group}`} scope="colgroup" colSpan={columns} className={BAND_CLASS}>
                    <div className="flex min-h-7 items-end gap-2">
                      <span>{groupLabel[group]}</span>
                      <span className="font-normal tabular-nums">{group === 'godkann' ? Math.max(rows.length, proposalCount) : rows.length}</span>
                      {group === 'koppla' && canWrite && exact.length > 0 && (
                        <Button variant="outline" className="ml-auto" disabled={ticked.length === 0} onClick={pressExact}>
                          {t('exact_press', { count: ticked.length })}
                        </Button>
                      )}
                    </div>
                  </th>
                </tr>
                {rows.map((row) => renderRow(row))}
                {group === 'godkann' && proposalCount > PROPOSALS_READ && (
                  <tr>
                    <td colSpan={columns} className={TD_CLASS}>
                      <Link href="/pending" className={QUIET_LINK_CLASS}>
                        {t('proposals_more', { count: proposalCount - PROPOSALS_READ })}
                      </Link>
                    </td>
                  </tr>
                )}
              </tbody>
            ))}
            {list.onTheWay.length > 0 && (
              <tbody aria-labelledby="next-step-pa_vag">
                <tr>
                  <th id="next-step-pa_vag" scope="colgroup" colSpan={columns} className={BAND_CLASS}>
                    {/* Folded: nothing here waits for the person. */}
                    <button
                      type="button"
                      aria-expanded={onTheWayOpen}
                      onClick={() => setOnTheWayOpen((open) => !open)}
                      className="flex min-h-7 w-full items-end gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
                    >
                      <ChevronRightIcon
                        aria-hidden="true"
                        className={cn('mb-0.5 h-3.5 w-3.5 shrink-0 transition-transform duration-150', onTheWayOpen && 'rotate-90')}
                      />
                      <span>{groupLabel.pa_vag}</span>
                      <span className="font-normal tabular-nums">{list.onTheWay.length}</span>
                    </button>
                  </th>
                </tr>
                {onTheWayOpen && list.onTheWay.map((row) => renderRow(row, true))}
              </tbody>
            )}
          </table>
        </div>
      )}

      {skvBook && (
        <SkattekontoBookDialog
          row={skvBook}
          skattekontoAccount={toBook.skattekonto.account}
          open
          onOpenChange={(open) => {
            if (!open) setSkvBook(null)
          }}
          onBooked={() => {
            setSkvBook(null)
            void toBook.refreshSkattekonto()
          }}
          onMatch={() => {
            setSkvMatch(skvBook)
            setSkvBook(null)
          }}
          onLinked={() => void toBook.refreshSkattekonto()}
        />
      )}
      {matching && (
        <MatchVoucherDialog
          open
          onOpenChange={(open) => {
            if (!open) setMatching(null)
          }}
          transaction={matching.transaction}
          onLinked={() => {
            setMatching(null)
            void toBook.refreshBankRows()
          }}
          preferredJournalEntryId={matching.preferredJournalEntryId}
          preferredNote={matching.note}
        />
      )}
      {reviewing && (
        <ReadyMatchesDialog
          matches={reviewing}
          onOpenChange={(open) => {
            if (!open) setReviewing(null)
          }}
          onMatched={() => void toBook.refreshBankRows()}
        />
      )}
      {skvMatch && (
        <SkattekontoMatchDialog
          row={skvMatch}
          open
          onClose={() => setSkvMatch(null)}
          onMatched={() => {
            setSkvMatch(null)
            void toBook.refreshSkattekonto()
          }}
          skattekontoAccount={toBook.skattekonto.account}
        />
      )}
      <DestructiveConfirmDialog {...dialogProps} />
    </div>
  )
}
