'use client'

import { Fragment, useRef, type ReactNode } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { LIST_BLEED_CLASS } from '@/components/ui/dry-table-classes'
import { PageHeader } from '@/components/ui/page-header'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { RowSelectCheckbox, SortButton } from '@/components/ui/dry-table'
import { ContextPicker } from '@/components/common/ContextPicker'
import { useDoorName, type MailProvider } from '@/components/inkorg/door-icon'
import {
  ArrowTopRightOnSquareIcon,
  BanknotesIcon,
  BookOpenIcon,
  CheckBadgeIcon,
  ChevronDownIcon,
  ClipboardDocumentCheckIcon,
  ClockIcon,
  DocumentMagnifyingGlassIcon,
  EnvelopeIcon,
  LinkIcon,
  PencilSquareIcon,
  QuestionMarkCircleIcon,
  type Icon as AppIcon,
} from '@/components/icons'
import { BrandMark, GlyphMark } from '@/components/parties/BrandMark'
import { RowChevron } from '@/components/inkorg/row-parts'
import { RowFailure } from '@/components/ui/row-failure'
import { ProposalNumber } from '@/components/pending-operations/ProposalNumber'
import { useAccountNamesSource } from '@/components/pending-operations/use-account-names'
import { BulkApproveAllButton } from '@/components/pending-operations/bulk/BulkApproveButton'
import type { BulkApproval } from '@/components/pending-operations/bulk/use-bulk-approval'
import { toBookAmountLabel, toBookIsMoneyIn } from '@/lib/bookkeeping/to-book'
import type { TxSort, TxSortColumn } from '@/lib/lists/list-sort'
import { bookPerDayHref } from '@/lib/transactions/book-per-day'
import { shortDate } from '@/lib/inkorg/dates'
import { OVERDUE_CHIP } from '@/lib/status-display'
import type { NextStepList, NextStepPlace, NextStepRow, RowFold } from '@/lib/worklist/next-step-list'
import { mailboxOfSourceKey, nextPlace, openableKeys, placeCounts, removableItemId, type SourceKey } from '@/lib/worklist/decision-inbox'
import type { BulkSelection } from '@/lib/hooks/use-bulk-selection'
import type { IntakeSourceId } from '@/lib/intake/sources'
import { cn, formatDate } from '@/lib/utils'
import { useAccountWhy } from '@/components/supplier-invoices/attest/use-account-why'
import { useMatchWhat } from './match-words'
import { rowFace, sharedAsk, type RowAsk, type RowFaceSources } from './row-face'
import { SkatteverketMark } from './SkatteverketMark'
import { HelpPopover } from '@/components/ui/help-popover'

/** Each group's verb has its icon: beside the heading, and in the mark of a row that names nobody. */
const GROUP_ICON: Record<NextStepPlace, AppIcon> = {
  attestera: CheckBadgeIcon,
  ratta: PencilSquareIcon,
  svara: QuestionMarkCircleIcon,
  hantera: EnvelopeIcon,
  betala: BanknotesIcon,
  koppla: LinkIcon,
  bokfor: BookOpenIcon,
  hitta: DocumentMagnifyingGlassIcon,
  godkann: ClipboardDocumentCheckIcon,
  pa_vag: ClockIcon,
}

/**
 * A row is one line, as Hanterat's are: its date, the counterpart's mark (the
 * verb's icon where the row names nobody), its name with what it asks when
 * that differs from what the group asks, the red Förfallen where it is late,
 * its amount. The press shows on the press (:active).
 */
/** The source picker's first choice: every row, whatever way it came in. */
const ALL_SOURCES = '__all__'

/**
 * The groups whose line over the rows says what the rows do not: press Klar
 * (Hantera), nothing to do yet (På väg). The others named the group again or
 * said what every row already says; they are behind the "?".
 */
const LEAD_KEPT: ReadonlySet<NextStepPlace> = new Set<NextStepPlace>(['hantera', 'pa_vag'])

/** No fold unfolded. */
const NONE_UNFOLDED: ReadonlySet<string> = new Set()

const ROW_LINE_CLASS = cn(
  'flex min-h-11 min-w-0 flex-1 items-center gap-3 px-2 py-2 text-left text-[13px]',
  'active:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
)

/** The row's frame: the hairline under it and the hover over all of it, the selection box's column included. */
const ROW_FRAME_CLASS = 'group flex items-center border-b-hairline transition-colors duration-150 hover:bg-secondary/35'

/**
 * A row's name and what it asks. Where the list is wide the ask follows the
 * name on its line ("Vercel Inc. · Vem betalade?"); where it is narrow (a
 * phone, or a tablet with the menu beside the list) it takes a line of its
 * own under the name, so neither is cut to a word.
 */
function RowName({ title, ask, quiet, attn = false, number = null }: { title: string; ask: string | null; quiet: boolean; attn?: boolean; number?: ReactNode }) {
  return (
    <span data-ph-mask="" className={cn('min-w-0 flex-1 @xl:truncate', quiet ? 'text-muted-foreground' : 'text-strong')}>
      <span className="block truncate @xl:inline">
        {number}
        {title}
      </span>
      {ask && (
        <span className="block truncate text-xs text-muted-foreground @xl:inline @xl:text-[13px]">
          <span className="hidden @xl:inline">{' · '}</span>
          {attn ? <span className="text-attn">{ask}</span> : ask}
        </span>
      )}
    </span>
  )
}

/** An invoice to attest on another account than last time, or on none: it reads apart from the ones that can go through together. */
const needsALook = (ask: RowAsk | null) => ask?.kind === 'attest' && (!ask.account || ask.reason?.kind === 'differs')

/** What a row says of itself, never the question of its whole group: the account it lands on. */
const isRowFact = (ask: RowAsk | null) => ask?.kind === 'attest' || ask?.kind === 'account'

/** The id a row's element carries, so the keys can bring it into view. */
export function rowElementId(key: string): string {
  return `inkorg-rad-${key.replace(/[^A-Za-z0-9-]/g, '-')}`
}

/** The group words, by place: the verbs of the next step. */
export function useGroupLabel(): (place: NextStepPlace) => string {
  const tGroups = useTranslations('att_gora_list')
  const labels: Record<NextStepPlace, string> = {
    attestera: tGroups('group_attestera'),
    ratta: tGroups('group_ratta'),
    svara: tGroups('group_svara'),
    hantera: tGroups('group_hantera'),
    betala: tGroups('group_betala'),
    koppla: tGroups('group_koppla'),
    bokfor: tGroups('group_bokfor'),
    hitta: tGroups('group_hitta'),
    godkann: tGroups('group_godkann'),
    pa_vag: tGroups('group_pa_vag'),
  }
  return (place) => labels[place]
}

/** A row's ask in words: the opened row's main button where the list knows it, else its question. */
function useAskText(): (ask: RowAsk) => string {
  const t = useTranslations('decision_inbox')
  const tInkorg = useTranslations('inkorg')
  const tAttest = useTranslations('attest_view')
  const accountWhy = useAccountWhy()
  const accountNames = useAccountNamesSource()
  const matchWhat = useMatchWhat()
  const locale = useLocale()
  return (ask) => {
    switch (ask.kind) {
      case 'text':
        return ask.text
      case 'document':
        return ask.paidOn
          ? tInkorg('q_already_paid_on', { date: shortDate(ask.paidOn, locale) })
          : tInkorg(`q_${ask.question}`, { voucher: ask.copyOf ?? 'none' })
      case 'other_company':
        return tInkorg('q_other_company')
      case 'match':
        return t('match_to', { what: matchWhat(ask.suggestion) })
      case 'link_paid':
        return t('link_paid', { voucher: ask.voucher })
      case 'book_payment':
        return t('book_payment')
      case 'book_salary':
        return t('book_salary_period', { period: ask.period })
      case 'skattekonto':
        return t('q_skattekonto')
      case 'missing':
        return tInkorg('q_missing')
      case 'pay':
        return t(ask.overdue ? 'ask_pay_overdue' : 'ask_pay_by', { date: shortDate(ask.dueDate, locale) })
      case 'attest':
        return [ask.account ? [ask.account.account, ask.account.name].filter(Boolean).join(' ') : tAttest('account_none'), accountWhy(ask.reason)]
          .filter(Boolean)
          .join(' · ')
      case 'rejected':
        return ask.comment ?? tAttest('rejected')
      case 'account':
        return [ask.account, accountNames[ask.account]].filter(Boolean).join(' ')
      case 'task':
        return t('task_meta')
      case 'reading':
        return tInkorg('row_reading')
      case 'expected':
        return t('ask_expected')
      case 'fold_feed':
        return ask.since
          ? t('fold_feed_since', { count: ask.count, date: shortDate(ask.since, locale) })
          : t('fold_feed', { count: ask.count })
      case 'fold_portal':
        return t('fold_portal', { count: ask.count })
      case 'fold_previous':
        return t('fold_previous', { count: ask.count, date: shortDate(ask.cutoff, locale) })
    }
  }
}

/**
 * The decision inbox's list, one place at a time: the shown group is the page
 * (its name and count head it, its question and lead line under them, the one
 * press that starts on the first beside the way-in picker), the menu's rows
 * under Inkorg switch between the groups (DashboardNav, inbox-places.ts), and
 * a phone, which has no menu beside the page, switches with a picker. A row
 * is a button (the keys move the focus between them, Enter opens one);
 * pressing it opens the row (`onOpen`). Under the list, the next group that
 * waits. Nothing is decided here.
 */
export function DecisionList({
  list,
  rows,
  shown,
  onShow,
  faceSources,
  onOpen,
  search,
  onSearch,
  sort,
  onSort,
  proposalCount,
  proposalsRead,
  exactCount,
  onPressExact,
  sources,
  source,
  onSource,
  mailProvider = null,
  selection,
  selectable,
  notices,
  stepLine,
  stepLeads = false,
  unfolded = NONE_UNFOLDED,
  onToggleFold,
  onFoldAction,
  onMarkPreviousSystem,
  approvals,
  attests,
}: {
  /** The list the counts are of, whatever is searched for. */
  list: NextStepList
  /** The shown place's rows, as the search and the sort leave them (row-search.ts, row-sort.ts). */
  rows: readonly NextStepRow[]
  /** The place whose rows are listed (shownPlace). */
  shown: NextStepPlace
  onShow: (place: NextStepPlace) => void
  /** What the rows' faces read: the items, questions and proposals as read. */
  faceSources: RowFaceSources
  onOpen: (key: string) => void
  /** What the shown place is searched for; '' lists every row. */
  search: string
  onSearch: (text: string) => void
  /** Which way the rows run, on their date or their amount; null when on neither (Koppla's own order). */
  sort: TxSort | null
  /** The Datum or the Belopp head was pressed. */
  onSort: (column: TxSortColumn) => void
  /** How many proposals wait in all, beyond the ones read. */
  proposalCount: number
  /** How many proposals the list reads at most. */
  proposalsRead: number
  /** The exact matches under Koppla the press confirms; 0 hides the press (and for a viewer). */
  exactCount: number
  onPressExact: () => void
  /** The ways in the rows came through, with their rows: the picker is left out when there are none. */
  sources: ReadonlyArray<{ source: SourceKey; rows: number }>
  /** The way in listed; null lists every row. */
  source: SourceKey | null
  onSource: (source: SourceKey | null) => void
  /** A connected mailbox's provider, so it wears its name. */
  mailProvider?: MailProvider
  /** The shown rows' bulk selection, by inbox item; left out, no row can be picked (a viewer). */
  selection?: BulkSelection
  /** The inbox items that may be picked for removing several at once. */
  selectable?: ReadonlySet<string>
  /** The page's news, under its heading and over the list. */
  notices?: ReactNode
  /** The next step the shown group offers (InkorgStepLine), under its lead line. */
  stepLine?: ReactNode
  /** The next step's button is the page's main one (the person's AI prepares): Börja med första steps back. */
  stepLeads?: boolean
  /** The folds shown unfolded, by key. */
  unfolded?: ReadonlySet<string>
  /** Unfold or fold one. */
  onToggleFold?: (key: string) => void
  /** A fold's one way through all its rows was pressed (for its event); the press itself goes where it goes. */
  onFoldAction?: (fold: RowFold, action: 'book_together' | 'open_portal' | 'mark_previous') => void
  /** Opens the confirm that marks the previous system's rows as booked there; left out, the fold offers none. */
  onMarkPreviousSystem?: () => void
  /**
   * Approving several proposals at once under Godkänn, as Att godkänna does
   * (use-bulk-approval.tsx): a box on each proposal that may go together,
   * the approve-all press in the group's head, and why an approval of the
   * last run did not go through, under its row (by operation id). Left out,
   * none (a viewer).
   */
  approvals?: { bulk: BulkApproval; failures: ReadonlyMap<string, string> }
  /** Attesting several at once under Attestera: the invoices picked, those that may be, and why one was refused (by invoice id). */
  attests?: { selection: BulkSelection; selectable: ReadonlySet<string>; failures: ReadonlyMap<string, string> }
}) {
  const t = useTranslations('decision_inbox')
  const tGroups = useTranslations('att_gora_list')
  const tList = useTranslations('to_book_list')
  const tInkorg = useTranslations('inkorg')
  const tPending = useTranslations('pending')
  const tCommon = useTranslations('common')
  const groupLabel = useGroupLabel()
  const askText = useAskText()
  const doorName = useDoorName(mailProvider)
  // A connected mailbox is named by its address: a company with several sees each one.
  const sourceName = (key: SourceKey): string => mailboxOfSourceKey(key) ?? doorName(key as IntakeSourceId)
  // Whether shift was held on the box's press: it extends the selection over a range.
  const shiftHeld = useRef(false)
  // The proposals that may be approved together (isBulkSelectable): each gets a box under Godkänn.
  const bulk = shown === 'godkann' ? (approvals?.bulk ?? null) : null
  const approvable = new Set(approvals ? approvals.bulk.eligible.map((op) => op.id) : [])

  const quiet = shown === 'pa_vag'
  // The field keeps its own text, so a key shows at once however long the list under it is.
  const searchField = useRef<HTMLInputElement>(null)
  const clearSearch = () => {
    if (searchField.current) {
      searchField.current.value = ''
      searchField.current.focus()
    }
    onSearch('')
  }
  const faces = rows.map((row) => {
    const face = rowFace(row, faceSources)
    return { row, face, ask: face.ask ? askText(face.ask) : null }
  })
  const shared = sharedAsk(faces.map((entry) => (isRowFact(entry.face.ask) ? null : entry.ask)))
  // The first row that opens: a fold's first row when the list starts with folds.
  const first = openableKeys(faces.map((entry) => entry.row), new Set(faces.map((entry) => entry.row.key)))[0] ?? null

  const renderRow = ({ row, face, ask }: (typeof faces)[number], inFold = false) => {
    if (row.subject.kind === 'fold') return renderFold({ row, face, ask }, row.subject.fold)
    const title = face.title ?? (row.subject.kind === 'task' ? tGroups('hantera_row_unnamed') : tList('unnamed'))
    const Verb = GROUP_ICON[row.place]
    // What the row's box picks: a proposal for approving several at once (Godkänn), else the
    // document for removing several at once; each list's own selection.
    const operationId = row.subject.kind === 'proposal' ? row.subject.operationId : null
    const attestId = row.subject.kind === 'attest' ? row.subject.supplierInvoiceId : null
    const itemId = removableItemId(row)
    const pick =
      operationId !== null
        ? approvals && approvable.has(operationId)
          ? { id: operationId, selection: approvals.bulk.selection }
          : null
        : attestId !== null
          ? attests?.selectable.has(attestId)
            ? { id: attestId, selection: attests.selection }
            : null
        : selection && itemId !== null && selectable?.has(itemId)
          ? { id: itemId, selection }
          : null
    const picked = pick !== null && pick.selection.selectedIds.has(pick.id)
    // An approval that did not go through says why under its row.
    const failure = operationId !== null ? (approvals?.failures.get(operationId) ?? null) : attestId !== null ? (attests?.failures.get(attestId) ?? null) : null
    return (
      <li key={row.key} className={cn(ROW_FRAME_CLASS, picked && 'bg-secondary/35', inFold && 'pl-6', failure && 'flex-wrap')}>
        {/* The lists' selection checkbox, in a column of its own beside the row's button and never
            inside it, so a press on the box never opens the row. Every row of every group keeps the
            column, also where nothing can be picked, so the dates stay in line from group to group.
            From a tablet up: a touch screen has no hover to show the box, so no room is kept for it. */}
        <span className="hidden w-6 shrink-0 items-center justify-end md:flex">
          {pick && (
            <RowSelectCheckbox
              checked={picked}
              revealed={pick.selection.selectedIds.size > 0}
              onClick={(event) => {
                shiftHeld.current = event.shiftKey
              }}
              onCheckedChange={() => pick.selection.toggle(pick.id, shiftHeld.current)}
              aria-label={tInkorg('bulk_select_row', { name: title })}
            />
          )}
        </span>
        <button type="button" id={rowElementId(row.key)} data-inbox-row={row.key} onClick={() => onOpen(row.key)} className={ROW_LINE_CLASS}>
          <span
            className={cn(
              'date-figures hidden w-[5.5rem] shrink-0 whitespace-nowrap text-xs @xl:block',
              row.overdue ? 'text-destructive' : 'text-muted-foreground',
            )}
          >
            {row.date ? formatDate(row.date) : null}
          </span>
          {face.counterpart?.skatteverket ? (
            <SkatteverketMark size={22} />
          ) : face.counterpart ? (
            <BrandMark name={face.counterpart.name} variant="mark" size={22} logoUrl={face.counterpart.logoUrl} className={quiet ? 'opacity-60' : undefined} />
          ) : (
            <GlyphMark size={22}>
              <Verb aria-hidden="true" className="h-3 w-3 text-muted-foreground" />
            </GlyphMark>
          )}
          <RowName
            title={title}
            ask={ask && ask !== shared ? ask : null}
            quiet={quiet}
            attn={needsALook(face.ask)}
            number={operationId !== null && <ProposalNumber op={faceSources.proposals.get(operationId)} className="mr-1.5" />}
          />
          {/* The one exception a row shows: late with money left. */}
          {row.overdue && (
            <Badge variant={OVERDUE_CHIP} className="shrink-0">
              {t('overdue')}
            </Badge>
          )}
          <span
            data-ph-mask=""
            className={cn(
              'shrink-0 whitespace-nowrap font-medium tabular-nums',
              quiet ? 'text-muted-foreground' : toBookIsMoneyIn(face.figure) ? 'text-success' : 'text-strong',
            )}
          >
            {toBookAmountLabel(face.figure)}
          </span>
          <RowChevron />
        </button>
        {failure && (
          <RowFailure className="basis-full px-2 pb-2 md:pl-8">
            <span data-ph-mask="">{failure}</span>
          </RowFailure>
        )}
      </li>
    )
  }

  /**
   * A fold: one row for the rows that are dealt with together (RowFold). Its
   * press unfolds it, and its rows open as they do on their own; beside it
   * the one way through them all: a feed's rows are booked together on
   * Transaktioner (its account's rows, where several are booked as one
   * samlingsverifikat), a portal's invoices are fetched on the portal.
   */
  const renderFold = ({ row, face, ask }: (typeof faces)[number], fold: RowFold) => {
    const open = unfolded.has(row.key)
    const title = fold.kind === 'previous' ? t('fold_previous_title') : (face.title ?? tList('unnamed'))
    const action =
      fold.kind === 'feed'
        ? // It books from every row of the account: not offered beside the ones a search found.
          fold.cashAccountId && search.trim() === ''
          ? { href: bookPerDayHref(fold.cashAccountId), label: t('fold_feed_action'), external: false }
          : null
        : fold.kind === 'portal'
          ? { href: fold.url, label: t('fold_portal_action'), external: true }
          : null
    const members = open ? fold.members.map((member: NextStepRow) => {
      const memberFace = rowFace(member, faceSources)
      return { row: member, face: memberFace, ask: memberFace.ask ? askText(memberFace.ask) : null }
    }) : []
    return (
      <Fragment key={row.key}>
        <li className={ROW_FRAME_CLASS}>
          <span className="hidden w-6 shrink-0 md:flex" />
          <button
            type="button"
            id={rowElementId(row.key)}
            aria-expanded={open}
            onClick={() => onToggleFold?.(row.key)}
            className={ROW_LINE_CLASS}
          >
            <span className="date-figures hidden w-[5.5rem] shrink-0 whitespace-nowrap text-xs text-muted-foreground @xl:block">
              {row.date ? formatDate(row.date) : null}
            </span>
            {fold.kind === 'previous' ? (
              <GlyphMark size={22}>
                <ClockIcon aria-hidden="true" className="h-3 w-3 text-muted-foreground" />
              </GlyphMark>
            ) : (
              <BrandMark name={face.counterpart?.name ?? title} variant="mark" size={22} logoUrl={face.counterpart?.logoUrl ?? null} />
            )}
            <RowName title={title} ask={ask} quiet={false} />
            <ChevronDownIcon aria-hidden="true" className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150', open && 'rotate-180')} />
          </button>
          {action &&
            (action.external ? (
              <a
                href={action.href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => onFoldAction?.(fold, 'open_portal')}
                className={cn(QUIET_LINK_CLASS, 'inline-flex shrink-0 items-center gap-1 px-2 text-[13px]')}>
                {action.label}
                <ArrowTopRightOnSquareIcon aria-hidden="true" className="h-3.5 w-3.5" />
              </a>
            ) : (
              <Link href={action.href} onClick={() => onFoldAction?.(fold, 'book_together')} className={cn(QUIET_LINK_CLASS, 'shrink-0 px-2 text-[13px]')}>
                {action.label}
              </Link>
            ))}
          {fold.kind === 'previous' && onMarkPreviousSystem && (
            <button
              type="button"
              onClick={() => {
                onFoldAction?.(fold, 'mark_previous')
                onMarkPreviousSystem()
              }}
              className={cn(QUIET_LINK_CLASS, 'shrink-0 px-2 text-[13px]')}
            >
              {t('fold_previous_action')}
            </button>
          )}
        </li>
        {members.map((entry) => renderRow(entry, true))}
      </Fragment>
    )
  }

  const sortHead = (column: TxSortColumn, label: string, align?: 'right') => (
    <SortButton label={label} direction={sort?.column === column ? sort.direction : null} onSort={() => onSort(column)} align={align} saysDirection />
  )
  const pressExact = shown === 'koppla' && exactCount > 0
  // Godkänn's approve-all, as Att godkänna's top bar has it: the spot check first when more wait than it shows.
  const approveAll = bulk !== null && bulk.eligible.length > 0
  const counts = placeCounts(list, proposalCount)
  const countOf = (place: NextStepPlace) => counts.find((entry) => entry.place === place)?.count ?? 0
  const next = nextPlace(list, shown)
  const placePicker = (className?: string) => (
    <ContextPicker
      className={className}
      ariaLabel={tGroups('places_label')}
      value={shown}
      onChange={(id) => {
        const place = counts.find((entry) => entry.place === id)?.place
        if (place) onShow(place)
      }}
      // The heading names the group already: the picker names what it does.
      triggerLabel={tGroups('places_label')}
      items={counts.map((entry) => ({ id: entry.place, label: groupLabel(entry.place), annotation: String(entry.count) }))}
    />
  )
  return (
    <>
      {/* The group is the page: its name and count head it, as a mailbox's folder heads its list; the
          menu's rows under Inkorg switch between the groups (a phone, without the menu, has the picker). */}
      <PageHeader
        title={
          <>
            {groupLabel(shown)}{' '}
            <span data-ph-mask="" className="font-normal tabular-nums text-muted-foreground">
              {countOf(shown)}
            </span>
          </>
        }
        help={
          // What the group is, behind the "?" beside its name, before what the Inkorg is: the line
          // under the heading that only said the group's name again left the page.
          <HelpPopover>
            <p>{tGroups(`lead_${shown}`)}</p>
            <p className="mt-2">{t('help')}</p>
          </HelpPopover>
        }
        action={
          <>
            {/* Inkommande's door views, a filter over every group: the rows that came in one way. */}
            {sources.length > 0 && (
              <ContextPicker
                ariaLabel={tInkorg('rail_mailboxes')}
                value={source ?? ALL_SOURCES}
                onChange={(id) => onSource(sources.find((entry) => entry.source === id)?.source ?? null)}
                triggerLabel={source ? sourceName(source) : tGroups('all_sources')}
                items={[
                  { id: ALL_SOURCES, label: tGroups('all_sources') },
                  ...sources.map((entry) => ({ id: entry.source, label: sourceName(entry.source), annotation: String(entry.rows) })),
                ]}
              />
            )}
            {pressExact && (
              <Button size="toolbar" onClick={onPressExact}>
                {tGroups('exact_press', { count: exactCount })}
              </Button>
            )}
            {approveAll && (
              <BulkApproveAllButton
                bulk={bulk}
                idle={tPending('approve_proposals', { count: bulk.eligible.length })}
                onPress={bulk.pressFromList}
                canWrite
                rejecting={bulk.rejecting}
              />
            )}
            {!quiet && first && (
              <Button size="toolbar" variant={pressExact || stepLeads || approveAll ? 'outline' : 'default'} onClick={() => onOpen(first)}>
                {tGroups('start_first')}
              </Button>
            )}
          </>
        }
      />
      {notices}
      <div className={cn(LIST_BLEED_CLASS, 'min-w-0')}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-2 pb-3">
          {placePicker('md:hidden')}
          {/* One line over the rows, only where it says something they do not: the question every row
              asks, said once, and what to do in Hantera and På väg. */}
          {(shared || LEAD_KEPT.has(shown)) && (
            <p className="order-last basis-full text-[13px] text-muted-foreground md:order-none md:basis-auto">
              {shared && <span className="font-medium text-strong">{LEAD_KEPT.has(shown) ? `${shared} ` : shared}</span>}
              {LEAD_KEPT.has(shown) && tGroups(`lead_${shown}`)}
            </p>
          )}
          <ToolbarSearch
            ref={searchField}
            containerClassName={TOOLBAR_SEARCH_END_CLASS}
            placeholder={tList('search_placeholder')}
            aria-label={tList('search_placeholder')}
            defaultValue={search}
            onChange={(e) => onSearch(e.target.value)}
          />
        </div>
        {/* Why Godkänn's approve-all takes fewer than the group holds, as Att godkänna says it. */}
        {bulk && bulk.eligible.length > 0 && bulk.excluded > 0 && (
          <p className="px-2 pb-3 text-[13px] text-muted-foreground">
            {tPending('rutin_bulk_split', { together: bulk.eligible.length, apart: bulk.excluded })}
          </p>
        )}
        {stepLine}
        {/* A container: a row lays itself out by the list's width, which beside the menu on a tablet is a phone's. */}
        {faces.length > 0 ? (
          <>
            {/* Bankrader's two sorting heads, in line with the rows' dates (past the selection box's column) and amounts (short of the chevron's). */}
            <div className="flex items-center justify-between px-2 text-xs font-medium leading-4 text-muted-foreground sm:pr-9 md:pl-8">
              {sortHead('date', tList('col_date'))}
              {sortHead('amount', tList('col_amount'), 'right')}
            </div>
            <ul className="stagger-enter @container border-t-hairline">{faces.map((entry) => renderRow(entry))}</ul>
          </>
        ) : (
          // No hits: one muted line where the first row would be, as in Att bokföra.
          <div className="flex flex-wrap items-center gap-x-3 px-2 py-3 text-[13px] text-muted-foreground">
            <span>{tList('no_hits')}</span>
            <Button variant="link" onClick={clearSearch}>
              {tCommon('clear_search')}
            </Button>
          </div>
        )}
        {shown === 'godkann' && proposalCount > proposalsRead && (
          <p className="px-2 py-3">
            <Link href="/pending" className={QUIET_LINK_CLASS}>
              {tGroups('proposals_more', { count: proposalCount - proposalsRead })}
            </Link>
          </p>
        )}
        {/* The way on once a group is done: the next one that waits, one press away. */}
        {next && (
          <p className="px-2 pt-4 text-[13px] text-muted-foreground">
            {tGroups('next_lead')}{' '}
            <button type="button" onClick={() => onShow(next)} className={QUIET_LINK_CLASS}>
              {`${groupLabel(next)} ${countOf(next)}`}
            </button>
          </p>
        )}
      </div>
    </>
  )
}
