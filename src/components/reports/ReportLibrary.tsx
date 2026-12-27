'use client'

import { useCallback, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { MagnifyingGlassIcon, XMarkIcon } from '@/components/icons'
import { TH_CLASS, TD_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import { useAccounts } from '@/lib/reference-data/hooks'
import { cn, formatDate } from '@/lib/utils'
import {
  getLibrarySections,
  reportMatchesQuery,
  type ReportDescriptor,
} from '@/lib/reports/catalog'
import type { EntityType } from '@/types'

/**
 * The report catalog as one dry table (concept "Tabellen"): band rows carry
 * the accounting taxonomy, each report is a single clickable line with its
 * description in muted ink and a "Senast öppnad" column fed from the
 * per-company recents. One report = one row = one destination.
 */
export function ReportLibrary({
  entityType,
  hasEmployees,
  dimensionsEnabled,
  hasVatRegistration,
  openedAt,
  onOpen,
}: {
  entityType?: EntityType
  hasEmployees?: boolean
  dimensionsEnabled?: boolean
  hasVatRegistration?: boolean
  /** slug -> epoch ms for the "Senast öppnad" column. */
  openedAt: Record<string, number>
  /** Open a report; a picksAccount report passes the account picked in its row. */
  onOpen: (slug: string, accountNumber?: string) => void
}) {
  const t = useTranslations('reports')
  const [query, setQuery] = useState('')
  const allSections = getLibrarySections(entityType, hasEmployees, dimensionsEnabled, hasVatRegistration)

  // Matched against the translated name and description plus the descriptor's
  // synonyms, so the vocabulary someone arrives with ("verifikat per konto")
  // reaches the report even when we named it something else ("Huvudbok").
  const sections = useMemo(() => {
    if (!query.trim()) return allSections
    return allSections
      .map((section) => ({
        ...section,
        items: section.items.filter((item) =>
          reportMatchesQuery(
            `${t(item.labelKey)} ${t(item.descKey)} ${item.searchTerms ?? ''}`,
            query,
          ),
        ),
      }))
      .filter((section) => section.items.length > 0)
  }, [allSections, query, t])

  const lastOpenedLabel = (slug: string): string => {
    const at = openedAt[slug]
    if (!at) return ''
    const days = Math.floor((Date.now() - at) / 86_400_000)
    if (days === 0) return t('opened_today')
    if (days === 1) return t('opened_yesterday')
    return formatDate(new Date(at))
  }

  return (
    <div className="space-y-4">
      {/* The search ends the toolbar row at the one list-search width (V7
          list toolbars), a full row on a phone. */}
      <div className="flex">
      <div className="relative w-full sm:ml-auto sm:w-60">
        <MagnifyingGlassIcon
          className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          // Deliberately not type="search": WebKit adds its own cancel button,
          // which would sit next to the X below as a second clear affordance.
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('search_placeholder')}
          aria-label={t('search_placeholder')}
          className="h-8 rounded-md pl-8 pr-8 text-[13px]"
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery('')}
            aria-label={t('search_clear')}
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm p-1 text-muted-foreground transition-colors duration-150 hover:text-foreground"
          >
            <XMarkIcon className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
      </div>

      {sections.length === 0 ? (
        // No hits: one muted line where the rows would be, with the quiet way back.
        <p className="px-1 py-3 text-[13px] text-muted-foreground">
          {/* data-ph-mask: the search term is user data */}
          <span data-ph-mask="">{t('search_no_results', { query: query.trim() })}</span>{' '}
          <button type="button" className={QUIET_LINK_CLASS} onClick={() => setQuery('')}>
            {t('search_clear')}
          </button>
        </p>
      ) : (
        <div className="-mx-2 overflow-x-auto" role="region" aria-label={t('title')}>
          <table className="w-full border-collapse text-[13px] max-sm:block">
            {/* On a phone each report is one block, its description under the name: three
                columns left the description a sliver and pushed the date off the edge. */}
            <thead className="max-sm:hidden">
              <tr>
                <th className={cn(TH_CLASS, 'w-[240px]')}>{t('col_report')}</th>
                <th className={TH_CLASS}>{t('col_description')}</th>
                <th className={cn(TH_CLASS, 'w-[130px] text-right')}>{t('col_last_opened')}</th>
              </tr>
            </thead>
            {/* Stagger is the entry animation for the library as it loads. It
                must not re-run per keystroke while filtering, or every widening
                edit replays a 360ms cascade under the user's eyes. */}
            <tbody className={cn('max-sm:block', !query.trim() && 'stagger-enter')}>
              {sections.map((section) => (
                <SectionRows
                  key={section.category}
                  label={t(section.labelKey)}
                  items={section.items}
                  lastOpenedLabel={lastOpenedLabel}
                  onOpen={onOpen}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function SectionRows({
  label,
  items,
  lastOpenedLabel,
  onOpen,
}: {
  label: string
  items: ReportDescriptor[]
  lastOpenedLabel: (slug: string) => string
  onOpen: (slug: string, accountNumber?: string) => void
}) {
  const t = useTranslations('reports')
  // The picksAccount row whose description has turned into the account search.
  const [pickingSlug, setPickingSlug] = useState<string | null>(null)
  return (
    <>
      <tr className="max-sm:block">
        <td
          colSpan={3}
          className="border-b-hairline px-4 pt-4 pb-1 text-xs font-medium text-muted-foreground max-sm:block max-sm:px-2"
        >
          {label}
        </td>
      </tr>
      {items.map((item) => (
        <tr
          key={item.slug}
          className="group cursor-pointer transition-colors duration-150 hover:bg-secondary/35 max-sm:block max-sm:border-b-hairline max-sm:py-2"
          onClick={() => (item.picksAccount ? setPickingSlug(item.slug) : onOpen(item.slug))}
        >
          <td className={cn(TD_CLASS, 'sm:whitespace-nowrap max-sm:block max-sm:h-auto max-sm:border-0 max-sm:pb-0.5 max-sm:pt-1 max-sm:font-medium')}>
            <span className="flex items-center gap-2">
              {t(item.labelKey)}
              <EntityMark item={item} />
              {item.params === 'calendar' && (
                <Badge variant="secondary" className="font-normal">
                  {t('calendar_badge')}
                </Badge>
              )}
            </span>
          </td>
          <td className={cn(TD_CLASS, 'text-muted-foreground max-sm:block max-sm:h-auto max-sm:border-0 max-sm:pb-1 max-sm:pt-0')}>
            {pickingSlug === item.slug ? (
              <ReportAccountPick
                onPick={(accountNumber) => onOpen(item.slug, accountNumber)}
                onLeave={() => setPickingSlug(null)}
              />
            ) : (
              t(item.descKey)
            )}
          </td>
          <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums text-muted-foreground max-sm:hidden')}>
            {lastOpenedLabel(item.slug)}
          </td>
        </tr>
      ))}
    </>
  )
}

/**
 * The account search a picksAccount row (Kontoanalys) shows in place of its
 * description: the account picker the forms use, focused, over the company's
 * whole chart (an inactive account keeps its ledger). Picking an account (or
 * typing its four digits) opens the report for it; four digits the chart
 * does not hold open nothing and leave the picker's no-match list showing.
 * Leaving the field gives the row its description back.
 */
function ReportAccountPick({
  onPick,
  onLeave,
}: {
  onPick: (accountNumber: string) => void
  onLeave: () => void
}) {
  const t = useTranslations('reports')
  const { accounts } = useAccounts(false)
  const [value, setValue] = useState('')
  const focus = useCallback((input: HTMLInputElement | null) => input?.focus(), [])
  // The picker also commits a typed number outside the chart (a form
  // activates it at booking); a report has nothing to show for one.
  const pickInChart = (accountNumber: string) => {
    if (accounts.some((account) => account.account_number === accountNumber)) onPick(accountNumber)
  }
  return (
    <div
      className="w-72 max-w-full"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onLeave()
      }}
    >
      <AccountCombobox
        value={value}
        accounts={accounts}
        onChange={setValue}
        onCommit={pickInChart}
        inputRef={focus}
        placeholder={t('kontoanalys_placeholder')}
        className="h-8"
      />
    </div>
  )
}

function EntityMark({ item }: { item: ReportDescriptor }) {
  const t = useTranslations('reports')
  if (!item.entityType) return null
  const forms: readonly EntityType[] = Array.isArray(item.entityType) ? item.entityType : [item.entityType]
  return (
    <span className="text-xs text-muted-foreground">
      {forms.map((form) => t(`entity_mark_${form}`)).join(' / ')}
    </span>
  )
}
