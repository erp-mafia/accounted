'use client'

import { useState, useMemo, useCallback, useRef, Suspense } from 'react'
import dynamic from 'next/dynamic'
import { useLocale, useTranslations } from 'next-intl'
import { useArticles } from '@/lib/reference-data/hooks'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { useSearchParams, useRouter, usePathname } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { PageHeaderActions } from '@/components/ui/page-header-actions'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { CreateDrawer } from '@/components/ui/create-drawer'
import { Skeleton } from '@/components/ui/skeleton'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { AttnLine } from '@/components/ui/attn-line'
import { ListPageSkeleton } from '@/components/common/ListPageSkeleton'
import { TD_CLASS, TH_CLASS, RowSelectCheckbox, SHOW_MORE_STEP, ShowMoreFooter, SortableTh } from '@/components/ui/dry-table'
import { useUrlSort } from '@/lib/hooks/use-url-sort'
import { useListViewAddress } from '@/lib/hooks/use-list-view-address'
import { readListSearch } from '@/lib/navigation/list-view-query'
import { useBulkSelection } from '@/lib/hooks/use-bulk-selection'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { CubeIcon, LockClosedIcon, PlusIcon } from '@/components/icons'
import { ActivateAccountsDialog } from '@/components/bookkeeping/ActivateAccountsDialog'
import {
  useSubmitWithAccountActivation,
  throwOnStructuredError,
} from '@/lib/hooks/use-submit-with-account-activation'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { ContextPicker } from '@/components/common/ContextPicker'
import { RegisterActionsMenu } from '@/components/import/RegisterActionsMenu'
import { RemoveArticlesBar } from '@/components/articles/RemoveArticlesBar'
import { cn, formatRowAmount } from '@/lib/utils'
import { compareArticles } from '@/lib/articles/sort'
import {
  ALL_CURRENCIES,
  listArticleCurrencies,
  matchesCurrencyScope,
  resolveCurrencyScope,
} from '@/lib/articles/currency-scope'
import Link from 'next/link'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import type { Article, ArticleType, CreateArticleInput } from '@/types'

const ArticleForm = dynamic(
  () => import('@/components/articles/ArticleForm'),
  {
    loading: () => (
      <div className="space-y-4 py-4" role="status">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    ),
  },
)

const ARTICLE_TYPE_LABEL_KEYS: Record<ArticleType, string> = {
  vara: 'type_vara',
  tjanst: 'type_tjanst',
}

type SortColumn = 'name' | 'article_number' | 'type' | 'unit' | 'price_excl_vat' | 'vat_rate'

const SORTABLE_COLUMNS: ReadonlyArray<SortColumn> = [
  'name',
  'article_number',
  'type',
  'unit',
  'price_excl_vat',
  'vat_rate',
]

function compareStrings(a: string, b: string): number {
  return a.localeCompare(b, 'sv', { sensitivity: 'base' })
}

function ArticlesPageInner() {
  const { canWrite } = useCanWrite()
  // The register from the session cache (lib/reference-data), inactive
  // articles included; /api/articles pages past PostgREST's 1000-row cap,
  // which the direct select here did not. A create refreshes every picker.
  const { articles, isLoading, error: articlesError, refresh: refreshArticles } = useArticles({ includeInactive: true })
  // A failed first load says so in place of the rows; a failed refresh keeps
  // the rows on screen and says so in one line above them.
  const loadFailed = Boolean(articlesError) && articles.length === 0
  const refreshFailed = Boolean(articlesError) && articles.length > 0
  const [visibleCount, setVisibleCount] = useState(SHOW_MORE_STEP)
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const [isCreating, setIsCreating] = useState(false)
  // A refused create is said in the drawer's footer, beside Skapa artikel.
  const [createError, setCreateError] = useState<string | null>(null)
  const { toast } = useToast()
  const t = useTranslations('articles')
  const tCommon = useTranslations('common')
  const errorLocale = useLocale() as ErrorLocale

  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  // The search opens from the address and the address follows it (?q=, as
  // the sort and the currency keep theirs), so Back from an article shows
  // the register as it was.
  const [searchTerm, setSearchTerm] = useState(() => readListSearch(searchParams))
  useListViewAddress('/articles', { q: searchTerm })

  // Currency scope (#1189). In the URL like the sort, so a filtered register
  // survives opening an article and coming back, and can be linked to.
  const currencyParam = searchParams.get('currency')
  // Default to the user's own article numbering (numeric-aware), issue #1053.
  const resetVisible = useCallback(() => setVisibleCount(SHOW_MORE_STEP), [])
  const { column: sortColumn, direction: sortDir, toggle: updateSort } = useUrlSort(
    SORTABLE_COLUMNS,
    'article_number',
    resetVisible,
  )

  // Create runs through useSubmitWithAccountActivation so an ACCOUNTS_NOT_IN_CHART
  // response (revenue account not yet activated) opens the standard
  // activate-and-retry dialog instead of failing: same UX as the journal entry form.
  const pendingCreateRef = useRef<CreateArticleInput | null>(null)
  const submitCreate = useCallback(async () => {
    const response = await fetch('/api/articles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pendingCreateRef.current),
    })
    return (await throwOnStructuredError(response)) as { data: Article }
  }, [])
  const {
    runSubmit: runCreate,
    dialog: activationDialog,
    confirm: confirmActivation,
    cancel: cancelActivation,
  } = useSubmitWithAccountActivation(submitCreate)

  async function handleCreateArticle(data: CreateArticleInput) {
    setIsCreating(true)
    setCreateError(null)
    pendingCreateRef.current = data
    try {
      await runCreate()
      toast({
        title: t('created_title'),
        description: t('created_description', { name: data.name }),
      })
      await invalidateReferenceData('ref:articles')
      setIsDialogOpen(false)
    } catch (err) {
      // The user closing the activation dialog is not an error worth toasting.
      if (!(err instanceof Error && err.message === 'cancelled')) {
        const body = (err as { body?: unknown }).body
        setCreateError(`${t('create_failed_title')}: ${getErrorMessage(body ?? err, { context: 'article', locale: errorLocale })}`)
      }
    } finally {
      setIsCreating(false)
    }
  }

  const availableCurrencies = useMemo(() => listArticleCurrencies(articles), [articles])
  const currencyFilter = resolveCurrencyScope(currencyParam, availableCurrencies)

  const updateCurrencyFilter = useCallback(
    (next: string) => {
      setVisibleCount(SHOW_MORE_STEP)
      const params = new URLSearchParams(searchParams.toString())
      if (next === ALL_CURRENCIES) params.delete('currency')
      else params.set('currency', next)
      const query = params.toString()
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
    },
    [searchParams, router, pathname],
  )

  const filteredArticles = useMemo(() => {
    const term = searchTerm.trim().toLowerCase()
    if (!term && currencyFilter === ALL_CURRENCIES) return articles
    return articles.filter((a) => {
      if (!matchesCurrencyScope(a, currencyFilter)) return false
      if (!term) return true
      return (
        a.name.toLowerCase().includes(term) ||
        a.name_en?.toLowerCase().includes(term) ||
        a.article_number?.toLowerCase().includes(term)
      )
    })
  }, [articles, searchTerm, currencyFilter])

  const sortedArticles = useMemo(() => {
    const arr = [...filteredArticles]
    arr.sort((a, b) => {
      let cmp = 0
      switch (sortColumn) {
        case 'price_excl_vat':
          cmp = a.price_excl_vat - b.price_excl_vat
          break
        case 'vat_rate':
          cmp = a.vat_rate - b.vat_rate
          break
        case 'name':
          cmp = compareStrings(a.name || '', b.name || '')
          break
        case 'article_number':
          cmp = compareArticles(a, b)
          break
        case 'type':
          cmp = compareStrings(a.type || '', b.type || '')
          break
        case 'unit':
          cmp = compareStrings(a.unit || '', b.unit || '')
          break
      }
      return sortDir === 'asc' ? cmp : -cmp
    })
    return arr
  }, [filteredArticles, sortColumn, sortDir])
  const visibleArticles = sortedArticles.slice(0, visibleCount)
  // The rows Ta bort acts on: select-all takes the whole filtered register, a
  // shift-click range walks the rows on screen, and a row the search or the
  // currency scope hides leaves the selection (useBulkSelection).
  const selection = useBulkSelection(
    sortedArticles.map((article) => article.id),
    { rangeIds: visibleArticles.map((article) => article.id) },
  )
  const { selectedIds, toggle: toggleSelect } = selection
  // onCheckedChange has no event: the click says whether shift was held.
  const shiftHeld = useRef(false)
  // No article at all, active or not: the first-time EmptyState stands alone,
  // with no toolbar, as there is nothing to filter (design.md convention 17).
  // A search without hits keeps the toolbar, so it can be cleared.
  const noArticlesYet = !isLoading && !loadFailed && !searchTerm && articles.length === 0

  return (
    <div className="space-y-8">
      {/* Page header (concept scene 27): title + import/export menu + Ny artikel */}
      <div className="page-header flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <h1 className="page-header-title">{t('title')}</h1>
        <PageHeaderActions className="flex flex-wrap items-center justify-end gap-2">
          <RegisterActionsMenu entity="articles" />
          <Button
            size="toolbar"
            disabled={!canWrite}
            title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            onClick={() => setIsDialogOpen(true)}
          >
            {canWrite ? (
              <PlusIcon className="h-4 w-4" />
            ) : (
              <LockClosedIcon className="h-4 w-4" />
            )}
            {t('new_article')}
          </Button>
          {/* A small record is created in a drawer over its list (V7 creation
              forms): the list stays in place behind it. */}
          <CreateDrawer
            open={isDialogOpen}
            onOpenChange={(open) => {
              setIsDialogOpen(open)
              if (!open) setCreateError(null)
            }}
            title={t('new_article')}
            formId="create-article-form"
            submitLabel={t('create_submit')}
            submitting={isCreating}
            error={createError}
          >
            <ArticleForm
              onSubmit={handleCreateArticle}
              isLoading={isCreating}
              formId="create-article-form"
            />
          </CreateDrawer>
        </PageHeaderActions>
      </div>

      {/* Toolbar: the currency filter, then search at the right end (V7 list toolbars) */}
      <div className={cn('flex flex-wrap items-center gap-2', noArticlesYet && 'hidden')}>
        {/* A single-currency register needs no scope: the chip would be a
            control with one meaningful position. */}
        {availableCurrencies.length > 1 && (
          <ContextPicker
            ariaLabel={t('currency_filter_aria')}
            value={currencyFilter}
            onChange={updateCurrencyFilter}
            triggerLabel={
              currencyFilter === ALL_CURRENCIES
                ? t('currency_filter_all')
                : t('currency_filter_selected', { currency: currencyFilter })
            }
            items={[
              { id: ALL_CURRENCIES, label: t('currency_filter_all') },
              ...availableCurrencies.map((code) => ({ id: code, label: code })),
            ]}
          />
        )}
        <ToolbarSearch
          containerClassName={TOOLBAR_SEARCH_END_CLASS}
          placeholder={t('search_placeholder')}
          value={searchTerm}
          onChange={(e) => {
            setSearchTerm(e.target.value)
            setVisibleCount(SHOW_MORE_STEP)
          }}
        />
      </div>

      {refreshFailed && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void refreshArticles() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}

      {isLoading ? (
        <TableSkeleton
          rows={6}
          columns={[
            { bar: 'w-12' },
            { bar: 'w-48', cell: 'w-full' },
            { bar: 'w-20', cell: 'hidden md:table-cell', right: true },
            { bar: 'w-10', cell: 'hidden sm:table-cell', right: true },
            { bar: 'w-16', right: true },
            { bar: 'w-10', cell: 'hidden sm:table-cell', right: true },
          ]}
        />
      ) : loadFailed ? (
        <LoadError title={t('load_failed_title')} onRetry={() => void refreshArticles()} />
      ) : sortedArticles.length === 0 ? (
        searchTerm ? (
          <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
            {/* The currency scope is part of why nothing matched, so it has to
                be named: otherwise the register reads as empty of the term
                when it is only empty inside the active scope.
                data-ph-mask: the search term is what the user typed. */}
            <span data-ph-mask="">
              {currencyFilter === ALL_CURRENCIES
                ? t('no_search_results_description', { term: searchTerm })
                : t('no_search_results_in_currency_description', {
                    term: searchTerm,
                    currency: currencyFilter,
                  })}
            </span>
            <Button variant="link" onClick={() => setSearchTerm('')}>
              {tCommon('clear_search')}
            </Button>
          </div>
        ) : (
          <EmptyState
            icon={CubeIcon}
            title={t('empty_title')}
            description={t('empty_description')}
            actionLabel={canWrite ? t('new_article') : undefined}
            onAction={canWrite ? () => setIsDialogOpen(true) : undefined}
          />
        )
      ) : (
        <>
          <div className="-mx-2 overflow-x-auto">
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  {canWrite && <th className={cn(TH_CLASS, 'w-[26px] !pl-1')} aria-hidden="true"></th>}
                  <SortableTh direction={sortColumn === 'article_number' ? sortDir : null} onSort={() => updateSort('article_number')} label={t('col_number')} />
                  <SortableTh direction={sortColumn === 'name' ? sortDir : null} onSort={() => updateSort('name')} label={t('col_name')} className="w-full" />
                  <SortableTh direction={sortColumn === 'type' ? sortDir : null} onSort={() => updateSort('type')} label={t('col_type')} className="hidden md:table-cell" />
                  <SortableTh direction={sortColumn === 'unit' ? sortDir : null} onSort={() => updateSort('unit')} label={t('col_unit')} className="hidden text-right sm:table-cell" />
                  <SortableTh direction={sortColumn === 'price_excl_vat' ? sortDir : null} onSort={() => updateSort('price_excl_vat')} label={t('col_price')} className="text-right" />
                  <SortableTh direction={sortColumn === 'vat_rate' ? sortDir : null} onSort={() => updateSort('vat_rate')} label={t('col_vat')} className="hidden text-right sm:table-cell" />
                </tr>
              </thead>
              <tbody className="stagger-enter">
                {visibleArticles.map((article) => (
                  <tr
                    key={article.id}
                    className={cn(
                      'group cursor-pointer transition-colors duration-150 hover:bg-secondary/35',
                      selectedIds.has(article.id) && 'bg-secondary/40',
                    )}
                    onClick={() => router.push(`/articles/${article.id}`)}
                  >
                    {/* Hover-revealed selection checkbox (supplier-invoices shape). */}
                    {canWrite && (
                      <td
                        className={cn(TD_CLASS, 'w-[26px] !pl-1 py-[9px] select-none')}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <RowSelectCheckbox
                          checked={selectedIds.has(article.id)}
                          revealed={selectedIds.size > 0}
                          onClick={(e) => {
                            shiftHeld.current = e.shiftKey
                          }}
                          onCheckedChange={() => toggleSelect(article.id, shiftHeld.current)}
                          aria-label={t('bulk_select_row', { name: article.name })}
                        />
                      </td>
                    )}
                    <td className={cn(TD_CLASS, 'whitespace-nowrap tabular-nums text-muted-foreground')}>
                      {article.article_number || '-'}
                    </td>
                    {/* Active is the normal state and says nothing; an inactive
                        article carries a muted suffix after its name. */}
                    <td className={cn(TD_CLASS, 'max-w-0 w-full')}>
                      <span className="flex min-w-0 items-baseline gap-2">
                        <Link
                          href={`/articles/${article.id}`}
                          className="truncate hover:underline"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {article.name}
                        </Link>
                        {!article.active && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {t('status_inactive')}
                          </span>
                        )}
                      </span>
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-muted-foreground md:table-cell')}>
                      {t(ARTICLE_TYPE_LABEL_KEYS[article.type])}
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right text-muted-foreground sm:table-cell')}>
                      {article.unit}
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
                      {formatRowAmount(article.price_excl_vat, article.currency)}
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums text-muted-foreground sm:table-cell')}>
                      {article.vat_rate} %
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Footer count (concept pgnote) */}
          <p className="px-1 text-xs text-muted-foreground tabular-nums">
            {t('count_footer', { count: sortedArticles.length })}
          </p>

          <ShowMoreFooter
            shown={visibleCount}
            total={sortedArticles.length}
            onMore={() => setVisibleCount((count) => count + SHOW_MORE_STEP)}
          />
        </>
      )}

      {/* Outside the list: removing the last article empties it, and the
          confirm still has to close. */}
      {canWrite && (
        <RemoveArticlesBar
          selection={selection}
          articles={sortedArticles}
          onRemoved={() => invalidateReferenceData('ref:articles')}
        />
      )}

      <ActivateAccountsDialog
        open={activationDialog.open}
        accountNumbers={activationDialog.accountNumbers}
        onConfirm={confirmActivation}
        onCancel={cancelActivation}
        confirmLabel={t('activate_and_save')}
      />
    </div>
  )
}

export default function ArticlesPage() {
  return (
    <Suspense fallback={<ListPageSkeleton />}>
      <ArticlesPageInner />
    </Suspense>
  )
}
