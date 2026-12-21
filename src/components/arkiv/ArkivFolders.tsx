'use client'

import { useCallback, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  BanknotesIcon,
  CheckBadgeIcon,
  DocumentArrowDownIcon,
  DocumentChartBarIcon,
  DocumentIcon,
  DocumentMagnifyingGlassIcon,
  DocumentTextIcon,
  PaperClipIcon,
  PencilSquareIcon,
  ShoppingBagIcon,
  UsersIcon,
  type Icon as AppIcon,
} from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LIST_BLEED_CLASS, QUIET_LINK_CLASS, TD_CLASS } from '@/components/ui/dry-table'
import { Folder, FOLDER_TILE_CLASS } from '@/components/skills/Folder'
import type { ArkivDocumentRow } from '@/app/api/arkiv/documents/route'
import type { ArkivFoldersResponse } from '@/app/api/arkiv/documents/folders/route'
import { DOC_TYPES } from '@/lib/documents/classify/taxonomy'
import { byAddedDay, folderHref, type FolderCount, type FolderKey } from '@/lib/arkiv/folders'
import { formatCurrency, formatDate } from '@/lib/utils'
import { stockholmYearMonth, todayIsoStockholm } from '@/lib/dates/iso'
import { useDayHeading } from '@/components/dashboard/DoneDays'

/**
 * The archive as a desktop of folders: one folder per kind of document, its
 * mark on the flap, its name and how many documents it holds under it. The
 * folder opens a little under the pointer (skills/Folder, the app's folder).
 * Choosing one opens it in place, at its own address (`?folder=`), so the
 * back button closes it: the folder stands open over its documents, newest
 * added first under the day each was added (Gjort's day headings), each the
 * same one line: date, title with its file, counterparty, amount, what it is
 * tied to.
 *
 * Counts come from the server over the whole archive and a folder loads its
 * own rows, a page at a time, when it opens.
 */
const PICKER_CLASS = 'h-8 w-auto gap-1.5 rounded-md px-3.5 text-[13px]'
const PAGE = 25
/** The app's folder colour, as the knowledge folders have it. */
const FOLDER_HUE = 34
const DESKTOP_CLASS = 'grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2'
/** The day a folder's documents were added, as Gjort heads its days: a 12px label over a hairline. */
const DAY_BAND_CLASS = 'border-b-hairline px-2 pb-1.5 pt-4 text-left align-bottom text-xs font-medium text-muted-foreground'

// Myndigheter is a stamp, not a bank; a receipt is a purchase already paid, so a bag, not a till slip (2026-09-24).
const ICONS: Record<FolderKey, AppIcon> = {
  agreements: PencilSquareIcon,
  authority: CheckBadgeIcon,
  corporate: DocumentChartBarIcon,
  receipts: ShoppingBagIcon,
  supplier_invoices: DocumentTextIcon,
  customer_invoices: DocumentArrowDownIcon,
  bank_statements: BanknotesIcon,
  payroll: UsersIcon,
  other: DocumentIcon,
  booked: PaperClipIcon,
  untyped: DocumentMagnifyingGlassIcon,
}

/** One paper in the folder per document, up to the three it has room for. */
const papersIn = (count: number): 1 | 2 | 3 => (count >= 3 ? 3 : count === 2 ? 2 : 1)

/**
 * A plain click on a link within /arkiv changes the address and nothing else:
 * the page already holds what it shows next, so it asks the server for no new
 * page. A click that opens a new tab or window stays the browser's.
 */
export function openInPlace(event: MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  window.history.pushState(null, '', event.currentTarget.href)
  // The address keeps its path, so nothing else takes the page to its top: the panel scrolls itself, a phone the window.
  document.getElementById('main-content')?.scrollTo(0, 0)
  window.scrollTo(0, 0)
}

interface FolderPage {
  rows: ArkivDocumentRow[]
  next: number | null
  loading: boolean
  failed: boolean
  /** Today in Stockholm, fixed when the rows landed, so the day headings do not move under a reader. */
  today: string
}

/**
 * The year filter of the folders. It sits first in the page toolbar
 * (V7 list toolbars: filters on the left, search at the right end), so the
 * page owns the chosen year and hands it to the folders.
 */
export function ArkivYearPicker({ year, onYear }: { year: string; onYear: (year: string) => void }) {
  const t = useTranslations('arkiv')
  const years = useMemo(() => {
    const now = stockholmYearMonth().year
    return Array.from({ length: 6 }, (_, i) => String(now - i))
  }, [])
  return (
    <Select value={year} onValueChange={onYear}>
      <SelectTrigger className={PICKER_CLASS} aria-label={t('all_years')}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{t('all_years')}</SelectItem>
        {years.map((y) => (
          <SelectItem key={y} value={y}>
            {y}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function ArkivFolders({
  folder = null,
  refreshKey = 0,
  year = 'all',
  onShowAllYears,
}: {
  /** The folder that is open; null shows them all. */
  folder?: FolderKey | null
  refreshKey?: number
  year?: string
  /** Clears the year filter; offered when the chosen year holds no documents. */
  onShowAllYears?: () => void
}) {
  const t = useTranslations('arkiv')
  const tCommon = useTranslations('common')
  // The counts, with the year they were read for: another year's stay on screen while this one's load, never after they failed.
  const [counted, setCounted] = useState<{ year: string; data: ArkivFoldersResponse } | null>(null)
  const [failed, setFailed] = useState(false)
  // Bumped by "Försök igen" to run the folder fetch again.
  const [attempt, setAttempt] = useState(0)
  const retry = () => {
    setFailed(false)
    setAttempt((n) => n + 1)
  }
  // By year and folder, so a late answer for another year never lands among this one's rows.
  const [pages, setPages] = useState<Record<string, FolderPage>>({})

  useEffect(() => {
    let cancelled = false
    const params = new URLSearchParams()
    if (year !== 'all') params.set('year', year)
    setPages({})
    fetch(`/api/arkiv/documents/folders?${params.toString()}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status))
        const { data } = (await res.json()) as { data: ArkivFoldersResponse }
        if (!cancelled) {
          setCounted({ year, data })
          setFailed(false)
        }
      })
      .catch(() => {
        if (cancelled) return
        setCounted((c) => (c?.year === year ? c : null))
        setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [year, refreshKey, attempt])

  const loadPage = useCallback(
    async (key: FolderKey, offset: number) => {
      const slot = `${year}:${key}`
      const today = todayIsoStockholm()
      setPages((m) => ({ ...m, [slot]: { rows: m[slot]?.rows ?? [], next: m[slot]?.next ?? null, loading: true, failed: false, today: m[slot]?.today ?? today } }))
      const params = new URLSearchParams({ folder: key, offset: String(offset), limit: String(PAGE) })
      if (year !== 'all') params.set('year', year)
      try {
        const res = await fetch(`/api/arkiv/documents?${params.toString()}`)
        if (!res.ok) throw new Error(String(res.status))
        const { data, next_offset } = (await res.json()) as { data: ArkivDocumentRow[]; next_offset: number | null }
        setPages((m) => ({ ...m, [slot]: { rows: offset === 0 ? data : [...(m[slot]?.rows ?? []), ...data], next: next_offset, loading: false, failed: false, today } }))
      } catch {
        setPages((m) => ({ ...m, [slot]: { rows: m[slot]?.rows ?? [], next: m[slot]?.next ?? null, loading: false, failed: true, today: m[slot]?.today ?? today } }))
      }
    },
    [year],
  )

  // An open folder loads its first page once.
  const page = folder ? pages[`${year}:${folder}`] : undefined
  useEffect(() => {
    if (folder && !page) void loadPage(folder, 0)
  }, [folder, page, loadPage])

  const emptyYear = (
    // An empty year is a filter with no hits, not an empty archive: it says which year and offers the rest.
    <EmptyState
      title={t('documents_empty_year_title', { year })}
      secondaryActionLabel={onShowAllYears ? t('documents_show_all_years') : undefined}
      onSecondaryAction={onShowAllYears}
    />
  )
  const empty = year === 'all' ? <EmptyState title={t('documents_empty_title')} description={t('documents_empty_body')} /> : emptyYear

  if (folder) {
    return (
      <OpenFolder
        folderKey={folder}
        folder={(counted?.year === year ? counted.data.folders.find((f) => f.key === folder) : null) ?? null}
        page={page}
        empty={empty}
        onLoad={(offset) => void loadPage(folder, offset)}
      />
    )
  }

  const summary = counted?.data ?? null
  const untyped = summary?.folders.find((f) => f.key === 'untyped')?.count ?? 0
  return (
    <div className="space-y-3">
      {summary && summary.total > 0 ? (
        <div className="text-xs text-muted-foreground">
          {t('tree_count', { count: summary.total })}
          {untyped > 0 ? ` · ${t('tree_untyped_count', { count: untyped })}` : ''}
        </div>
      ) : null}
      {failed && summary && (
        <AttnLine action={{ label: tCommon('retry'), onClick: retry }}>{tCommon('refresh_failed')}</AttnLine>
      )}
      {failed && !summary && <LoadError onRetry={retry} />}
      {!summary && !failed && (
        <LateReveal className={DESKTOP_CLASS}>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <Skeleton key={i} className="h-32 w-full rounded-lg" />
          ))}
        </LateReveal>
      )}
      {summary && summary.total === 0 && empty}
      {summary && summary.total > 0 && (
        <ul className={`stagger-enter ${DESKTOP_CLASS}`}>
          {summary.folders.map(({ key, count }) => {
            const Icon = ICONS[key]
            return (
              <li key={key} className="min-w-0">
                {/* Not prefetched: opening one asks the server for no page (openInPlace). */}
                <Link href={folderHref(key)} prefetch={false} onClick={openInPlace} className={FOLDER_TILE_CLASS}>
                  <Folder hue={FOLDER_HUE} size={72} papers={papersIn(count)} mark={<Icon className="h-5 w-5" />} />
                  <span className="flex min-w-0 max-w-full flex-col gap-0.5">
                    <span className="break-words text-[13px] font-medium leading-4 text-strong">{t(`folder_${key}` as never)}</span>
                    <span className="text-xs tabular-nums text-muted-foreground">{t('tree_count', { count })}</span>
                  </span>
                </Link>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

/**
 * One folder, opened: the folder standing open with what it holds beside it,
 * then its documents. Its name is the page's title (ArkivHome), so it is not
 * written again here.
 */
function OpenFolder({
  folderKey,
  folder,
  page,
  empty,
  onLoad,
}: {
  folderKey: FolderKey
  /** The folder's count and types; null until they are read, and when it holds nothing. */
  folder: FolderCount | null
  page: FolderPage | undefined
  empty: ReactNode
  onLoad: (offset: number) => void
}) {
  const t = useTranslations('arkiv')
  const tCommon = useTranslations('common')
  const router = useRouter()
  const Icon = ICONS[folderKey]
  const rows = page?.rows ?? []
  const dayHeading = useDayHeading(page?.today ?? '')
  // Whether there are more rows is the page's own answer (page.next). The count only says how many the next
  // page brings, and it can be missing or behind: that page is then called a full one.
  const left = folder ? folder.count - rows.length : 0
  const nextRows = left > 0 ? Math.min(PAGE, left) : PAGE

  const typeLabel = (docType: string) => ((DOC_TYPES as readonly string[]).includes(docType) ? t(`types.${docType}` as never) : docType)
  const fileMeta = (row: ArkivDocumentRow) => [row.file_name, row.page_count && row.page_count > 1 ? t('tree_pages', { count: row.page_count }) : null].filter(Boolean).join(' · ')
  const amountLabel = (row: ArkivDocumentRow) => {
    if (row.amount == null) return ''
    const period = row.period && row.period !== 'one_time' ? t(`period_short_${row.period}` as never) : ''
    return `${formatCurrency(row.amount, row.currency, { minimumFractionDigits: 2 })}${period}`
  }
  const linked = (row: ArkivDocumentRow) => {
    if (row.linked.held) return <Badge variant="warning">{t('graph_waiting_held')}</Badge>
    if (row.linked.unclassified) return <Badge variant="warning">{t('linked_say_what')}</Badge>
    if (row.linked.reading && !row.linked.voucher && !row.linked.journal_entry_id) return <span className="text-muted-foreground">{t('linked_reading')}</span>
    return row.linked.voucher ? t('record_verifikat', { voucher: row.linked.voucher }) : row.linked.journal_entry_id ? t('linked_verifikat') : ''
  }

  if (page && !page.loading && !page.failed && rows.length === 0) return empty

  const hint = folderKey === 'untyped' ? t('folder_untyped_hint') : folderKey === 'booked' ? t('folder_booked_hint') : null
  const mix = hint ?? (folder && folder.types.length > 1 ? folder.types.map((x) => `${typeLabel(x.doc_type)} ${x.count}`).join(', ') : null)

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-4">
        <Folder hue={FOLDER_HUE} size={72} open opening papers={papersIn(folder?.count ?? PAGE)} mark={<Icon className="h-5 w-5" />} />
        {folder ? (
          <div className="min-w-0 text-xs text-muted-foreground">
            <div className="tabular-nums text-foreground/80">{t('tree_count', { count: folder.count })}</div>
            {mix ? <div>{mix}</div> : null}
          </div>
        ) : null}
      </div>
      <div className={`${LIST_BLEED_CLASS} overflow-x-auto`}>
        {rows.length > 0 ? (
          // The title takes the width the other columns leave (w-full
          // max-w-0) and truncates only where the next filled column
          // starts; a column no row fills shrinks to its padding.
          <table className="w-full min-w-[46rem] border-collapse text-[13px]">
            {/* Under the day each was added, newest first; every row keeps the document's own date. */}
            {byAddedDay(rows).map(({ day, rows: dayRows }) => (
              <tbody key={day} className="stagger-enter" aria-labelledby={`arkiv-added-${day}`}>
                <tr>
                  <th id={`arkiv-added-${day}`} scope="rowgroup" colSpan={5} className={DAY_BAND_CLASS}>
                    {dayHeading(day)}
                  </th>
                </tr>
                {dayRows.map((row) => (
                  <tr key={row.document_id} className="cursor-pointer hover:bg-secondary/35" onClick={() => router.push(row.href)}>
                    <td className={`${TD_CLASS} whitespace-nowrap tabular-nums text-muted-foreground`}>{row.document_date ?? formatDate(row.created_at)}</td>
                    <td className={`${TD_CLASS} w-full max-w-0`} title={fileMeta(row)}>
                      <span className="block truncate">
                        <Link href={row.href} className={`${QUIET_LINK_CLASS} text-[13px] text-foreground`}>
                          {row.title}
                        </Link>
                        <span className="ml-2 text-xs text-muted-foreground">{fileMeta(row)}</span>
                      </span>
                    </td>
                    <td className={`${TD_CLASS} text-muted-foreground`} title={row.counterparty ?? undefined}>
                      {row.counterparty ? <span className="block max-w-[200px] truncate">{row.counterparty}</span> : null}
                    </td>
                    <td className={`${TD_CLASS} whitespace-nowrap text-right tabular-nums`}>{amountLabel(row)}</td>
                    <td className={`${TD_CLASS} whitespace-nowrap text-muted-foreground`}>{linked(row)}</td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        ) : null}
      </div>
      {!page || page.loading ? (
        <LateReveal className="space-y-2">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </LateReveal>
      ) : null}
      {page?.failed ? (
        rows.length === 0 ? (
          <LoadError onRetry={() => onLoad(0)} />
        ) : (
          <div className="flex flex-wrap items-center gap-x-3 text-[13px] text-muted-foreground">
            <span>{tCommon('refresh_failed')}</span>
            <Button variant="link" onClick={() => onLoad(rows.length)}>
              {tCommon('retry')}
            </Button>
          </div>
        )
      ) : null}
      {page && !page.loading && page.next != null ? (
        <button
          type="button"
          className="text-xs text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground"
          onClick={() => onLoad(page.next as number)}
        >
          {t('tree_show_more', { count: nextRows })}
        </button>
      ) : null}
    </div>
  )
}
