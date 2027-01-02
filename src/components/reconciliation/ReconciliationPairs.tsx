'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { EllipsisHorizontalIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { TD_CLASS, TH_CLASS, QUIET_LINK_CLASS, HOVER_REVEAL_CLASS } from '@/components/ui/dry-table'
import { VoucherPeekLink } from '@/components/bookkeeping/VoucherPeekLink'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { bankRowBookHref } from '@/lib/bookkeeping/booking-screen'
import { useBookingScreenEnabled } from '@/contexts/CompanyContext'
import type { ReconciliationAccount, ReconciliationItem } from '@/lib/reconciliation/schemas'
import { shortId } from '@/lib/invariants/uuid'

/**
 * Rows of the reconciliation flow (concept reconflow, the pairs):
 * the outside on the left, the ledger on the right, and between them the
 * sign that says whether they agree. A row with nothing on one side is the
 * work: a bank row with no verifikat, or a verifikat with no bank row. One
 * button carries the row's main action; the rest sit behind a menu.
 */

export interface PairRowProps {
  item: ReconciliationItem
  isSkv: boolean
  sourceLabel: string
  currency: string
  busy: boolean
  anyBusy: boolean
  onMatch: () => void
  onUnmatch: () => void
  onIgnore: () => void
  onUnignore: () => void
  onBook: () => void
  /**
   * Skattekonto: opens the manual match view. A row the ledger already holds
   * (covered_by_ledger) is linked there, so it becomes the row's main action
   * and booking moves behind the menu.
   */
  onLinkInstead?: () => void
  /** "Märk som IB" for a ledger row without a bank counterpart (bank accounts). */
  onMarkIb?: () => void
  /** Other bank accounts a stray transaction can be moved to. */
  moveTargets: ReconciliationAccount[]
  onMove: (target: ReconciliationAccount) => void
  /** Why this row's last action failed, said in a line under it (RowFailure). */
  failure?: string | null
}

const NUM = 'whitespace-nowrap text-right tabular-nums'
const DATE = 'whitespace-nowrap tabular-nums text-muted-foreground'
/**
 * Below sm (a phone) the row is three cells: what happened, the amount and
 * the action. The dates and the ledger's own columns hide; the ledger side
 * stacks under the bank row's text in the first cell, and a ledger row's
 * text and amount move into the first two cells.
 */
const DESKTOP_ONLY = 'hidden sm:table-cell'
/**
 * The texts wrap to a second line before they are cut: on a laptop the dates,
 * amounts and buttons leave the two text columns about 130px each. The
 * verifikat number and the chips move under a text that fills its line.
 */
const TEXT = 'min-w-0 line-clamp-2 break-words'
const LEDGER_LINE = 'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5'

export function PairsHead({ externalLabel }: { externalLabel: string }) {
  const t = useTranslations('reconciliation')
  return (
    <tr>
      <th className={cn(TH_CLASS, DESKTOP_ONLY, '!pl-0 w-[96px]')}>{t('col_date')}</th>
      <th className={cn(TH_CLASS, 'w-full max-sm:pl-0 sm:w-[30%]')}>
        <span className="sm:hidden">{t('col_event')}</span>
        <span className="hidden sm:inline">{externalLabel}</span>
      </th>
      <th className={cn(TH_CLASS, 'text-right sm:w-[120px]')}>{t('col_amount')}</th>
      <th className={cn(TH_CLASS, DESKTOP_ONLY, 'w-[96px] pl-6')}>{t('col_date')}</th>
      {/* The same share as the outside text: without one of its own this column
          got what the others left, about 20px on a laptop. */}
      <th className={cn(TH_CLASS, DESKTOP_ONLY, 'sm:w-[30%]')}>{t('v2_side_ledger')}</th>
      <th className={cn(TH_CLASS, DESKTOP_ONLY, 'w-[120px] text-right')}>{t('col_amount')}</th>
      <th className={cn(TH_CLASS, '!pr-0 sm:w-[150px]')} aria-hidden="true"></th>
    </tr>
  )
}

function Chip({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center rounded-md border border-border px-2 py-px text-xs text-muted-foreground">
      {children}
    </span>
  )
}

export function PairRow({
  item,
  isSkv,
  sourceLabel,
  currency,
  busy,
  anyBusy,
  onMatch,
  onUnmatch,
  onIgnore,
  onUnignore,
  onBook,
  onLinkInstead,
  onMarkIb,
  moveTargets,
  onMove,
  failure = null,
}: PairRowProps) {
  const t = useTranslations('reconciliation')
  const bookingScreen = useBookingScreenEnabled()
  const can = (a: ReconciliationItem['actions'][number]) => item.actions.includes(a)
  const voucherOf = (e: { voucher_series?: string | null; voucher_number?: number | null }) =>
    e.voucher_number != null ? formatVoucher({ voucher_series: e.voucher_series, voucher_number: e.voucher_number }) : null
  const money = (n: number) => formatCurrency(n, currency)
  const external = item.side === 'external'
  // The ledger already holds this event inside an unlinked verifikat on 1630
  // (a summarised one): link it, never book it a second time.
  const covered = external && isSkv && item.covered_by_ledger === true

  // ---- the ledger side -----------------------------------------------------
  // A verifikat row carries its own currency: on a foreign account one whose
  // lines state no amount in the account's currency is listed in kronor.
  // Its own date stands in the row's first cell; ledgerDate is a pair's.
  let ledgerDate: string | null = null
  let ledgerText: React.ReactNode = null
  let ledgerAmount: number | null = null
  if (!external) {
    ledgerAmount = item.amount
    // Verifikat linked to each other (a wrong verifikat and its rättelse):
    // the chip names the others, so the row reads as explained, by what.
    const settlement = item.settlement ?? null
    const settledWith = settlement
      ? settlement.counterparts.map((c) => voucherOf(c) ?? shortId(c.journal_entry_id)).join(', ')
      : ''
    ledgerText = (
      <span className={LEDGER_LINE}>
        <span className={TEXT} data-ph-mask title={item.description}>
          {item.description}
        </span>
        <VoucherPeekLink entryId={item.item_id} className={cn(QUIET_LINK_CLASS, 'shrink-0')} data-ph-mask>
          {voucherOf(item) ?? shortId(item.item_id)}
        </VoucherPeekLink>
        {item.entry_status === 'draft' && <Chip>{t('chip_draft')}</Chip>}
        {item.entry_status === 'reversed' && <Chip>{t('chip_reversed')}</Chip>}
        {item.awaiting_external && <Chip>{t('chip_awaiting', { source: sourceLabel })}</Chip>}
        {item.partially_linked && (
          <Chip>
            {t('chip_remainder', {
              total: money(item.partially_linked.entry_amount),
              count: item.partially_linked.linked_count,
            })}
          </Chip>
        )}
        {settlement && (
          <span className="shrink-0" data-ph-mask title={t('settled_title', { date: formatDate(settlement.settled_at) })}>
            <Chip>
              {settlement.state === 'broken'
                ? t('chip_settlement_broken', { vouchers: settledWith })
                : t('chip_settled_with', { vouchers: settledWith })}
            </Chip>
          </span>
        )}
      </span>
    )
  } else if (item.proposal && item.proposal.vouchers && item.proposal.vouchers.length > 1) {
    // An explaining set (#2293): the row equals several verifikat together.
    const set = item.proposal.vouchers
    ledgerAmount = set.reduce((s, v) => s + v.amount, 0)
    ledgerText = (
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5" title={t('proposal_set_title', { count: set.length })}>
        {set.map((v, i) => (
          <span key={v.journal_entry_id} className="flex items-center gap-1.5">
            {i > 0 && (
              <span className="text-muted-foreground" aria-hidden>
                +
              </span>
            )}
            <VoucherPeekLink entryId={v.journal_entry_id} className={QUIET_LINK_CLASS} data-ph-mask>
              {voucherOf(v) ?? shortId(v.journal_entry_id)}
            </VoucherPeekLink>
          </span>
        ))}
        <span className="text-xs text-muted-foreground">
          {t('confidence', { percent: Math.round(item.proposal.confidence * 100) })}
        </span>
      </span>
    )
  } else if (item.proposal) {
    const p = item.proposal
    ledgerDate = p.entry_date
    ledgerAmount = item.amount
    ledgerText = (
      <span className={LEDGER_LINE}>
        {p.description && (
          <span className={TEXT} data-ph-mask title={p.description}>
            {p.description}
          </span>
        )}
        <VoucherPeekLink entryId={p.journal_entry_id} className={cn(QUIET_LINK_CLASS, 'shrink-0')} data-ph-mask>
          {voucherOf(p) ?? shortId(p.journal_entry_id)}
        </VoucherPeekLink>
        <span className="shrink-0 text-xs text-muted-foreground">
          {t('confidence', { percent: Math.round(p.confidence * 100) })}
        </span>
      </span>
    )
  } else if (item.linked_journal_entry_id) {
    const linked = item.linked_entry ?? null
    ledgerAmount = item.amount
    ledgerDate = linked?.entry_date ?? null
    ledgerText = (
      <span className={LEDGER_LINE}>
        <VoucherPeekLink entryId={item.linked_journal_entry_id} className={cn(QUIET_LINK_CLASS, 'shrink-0')} data-ph-mask>
          {(linked ? voucherOf(linked) : null) ?? shortId(item.linked_journal_entry_id)}
        </VoucherPeekLink>
        {linked?.description ? <span className={cn(TEXT, 'text-muted-foreground')}>{linked.description}</span> : null}
        {item.link_problem === 'entry_draft' && <Chip>{t('chip_draft')}</Chip>}
        {item.link_problem === 'entry_reversed' && <Chip>{t('chip_reversed')}</Chip>}
        {item.link_problem === 'entry_missing' && <Chip>{t('chip_missing')}</Chip>}
      </span>
    )
  } else if (covered) {
    ledgerText = <Chip>{t('chip_covered')}</Chip>
  } else if (item.bucket === 'ignored') {
    ledgerText = <Chip>{t('v2_chip_ignored')}</Chip>
  } else if (item.bucket === 'upcoming') {
    ledgerText = <Chip>{t('bucket_upcoming')}</Chip>
  }
  // A bank row with nothing on the ledger side says so by being empty: the
  // group header above it already reads "saknas i bokföringen".

  // ---- actions: one button, the rest behind the menu -----------------------
  // Bokför on a bank row opens it on the booking screen where it is switched on.
  const openHref = item.item_type === 'transaction' ? bankRowBookHref(item.item_id, bookingScreen) : null
  let primary: React.ReactNode = null
  if (can('match') && item.proposal) {
    primary = (
      <Button variant="outline" onClick={onMatch} disabled={anyBusy} aria-busy={busy}>
        {t('row_match')}
      </Button>
    )
  } else if (covered && onLinkInstead) {
    primary = (
      <Button variant="outline" onClick={onLinkInstead} disabled={anyBusy}>
        {t('row_match')}
      </Button>
    )
  } else if (can('book') && isSkv) {
    // Opens the row's dialog; as on a bank row, nothing is booked on this click.
    primary = (
      <Button variant="outline" onClick={onBook} disabled={anyBusy}>
        {t('row_review_and_book')}
      </Button>
    )
  } else if (can('book') && openHref) {
    // The link opens the booking screen; nothing is booked on this click.
    primary = (
      <Button variant="outline" asChild>
        <Link href={openHref}>{t('row_review_and_book')}</Link>
      </Button>
    )
  } else if (can('unignore')) {
    primary = (
      <button type="button" onClick={onUnignore} disabled={anyBusy} className={QUIET_LINK_CLASS}>
        {t('row_unignore')}
      </button>
    )
  } else if (can('review') && !external) {
    primary = (
      <VoucherPeekLink entryId={item.item_id} className={QUIET_LINK_CLASS}>
        {t('row_review')}
      </VoucherPeekLink>
    )
  }
  const menu: Array<{ key: string; label: string; onSelect: () => void }> = []
  // Booking a covered row stays possible, as the deliberate second choice:
  // the dialog it opens explains what already covers the row.
  if (covered && onLinkInstead && can('book')) menu.push({ key: 'book', label: t('row_book_anyway'), onSelect: onBook })
  if (can('unmatch')) menu.push({ key: 'unmatch', label: t('row_unmatch'), onSelect: onUnmatch })
  if (can('ignore')) menu.push({ key: 'ignore', label: t('row_ignore'), onSelect: onIgnore })
  if (onMarkIb) menu.push({ key: 'ib', label: t('row_mark_ib'), onSelect: onMarkIb })
  for (const target of moveTargets) {
    menu.push({
      key: `move:${target.account_key}`,
      label: t('v2_move_to', { account: `${target.name} (${target.account_number})` }),
      onSelect: () => onMove(target),
    })
  }

  const ledgerMoney =
    ledgerAmount == null ? '' : external ? money(ledgerAmount) : formatCurrency(ledgerAmount, item.currency)

  return (
    <>
    <tr className="group transition-colors duration-150 hover:bg-secondary/35">
      <td className={cn(TD_CLASS, DESKTOP_ONLY, '!pl-0 date-figures', DATE)}>{formatDate(item.date)}</td>
      {external ? (
        <>
          <td className={cn(TD_CLASS, 'max-w-0 max-sm:pl-0')}>
            <span className={TEXT} data-ph-mask title={item.description}>
              {item.description}
            </span>
            {/* A phone: the ledger side, under the bank row's text (the pair
                it would be linked to). */}
            {ledgerText && <span className="mt-0.5 block overflow-hidden sm:hidden">{ledgerText}</span>}
          </td>
          <td className={cn(TD_CLASS, NUM)} data-ph-mask>
            {money(item.amount)}
          </td>
          <td className={cn(TD_CLASS, DESKTOP_ONLY, DATE, 'pl-6 date-figures')}>{ledgerDate ? formatDate(ledgerDate) : ''}</td>
          <td className={cn(TD_CLASS, DESKTOP_ONLY, 'max-w-0')}>{ledgerText}</td>
          <td className={cn(TD_CLASS, DESKTOP_ONLY, NUM)} data-ph-mask>
            {ledgerMoney}
          </td>
        </>
      ) : (
        <>
          {/* A verifikat with no outside row has nothing to stand beside, so
              its text takes the empty side's width too, up to its own amount.
              Two cells, because a colSpan counts the columns a phone hides. */}
          <td className={cn(TD_CLASS, 'max-w-0 pl-0 sm:hidden')}>{ledgerText}</td>
          <td colSpan={4} className={cn(TD_CLASS, DESKTOP_ONLY, 'max-w-0')}>
            {ledgerText}
          </td>
          <td className={cn(TD_CLASS, NUM)} data-ph-mask>
            {ledgerMoney}
          </td>
        </>
      )}
      <td className={cn(TD_CLASS, '!pr-0 text-right')}>
        <span className="inline-flex items-center justify-end gap-2">
          {primary}
          {menu.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={cn('text-muted-foreground hover:text-foreground data-[state=open]:opacity-100', HOVER_REVEAL_CLASS)}
                  aria-label={t('v2_more')}
                  disabled={anyBusy}
                >
                  <EllipsisHorizontalIcon className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {menu.map((m) => (
                  <DropdownMenuItem key={m.key} onSelect={m.onSelect}>
                    {m.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </span>
      </td>
    </tr>
    {failure && (
      <tr>
        <td colSpan={7} className="!pl-0 pb-2">
          <RowFailure>{failure}</RowFailure>
        </td>
      </tr>
    )}
    </>
  )
}
