'use client'

import { useState, useMemo } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { CheckIcon, MagnifyingGlassIcon, XMarkIcon } from '@/components/icons'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { matchesVoucherSearch } from '@/lib/reconciliation/voucher-search'
import { isStrongMatch } from '@/lib/reconciliation/match-strength'

/**
 * Map the endpoint's 0-1 match confidence (attached only when candidates are
 * ranked for a specific transaction) to a strength label, so the user can tell
 * an exact-amount hit from a fuzzy guess before vouching for an immutable
 * verifikat. Returns null when no confidence was attached, and for 0: the
 * endpoint's answer for a verifikat no match rule picked, listed so it can be
 * picked by hand. That is no hit, not a weak one.
 *
 * Chips mark exceptions (convention 5): a strong hit is the normal,
 * auto-selected case and renders as muted text; only the fuzzy guesses that
 * deserve a second look get a chip.
 */
function confidenceMark(
  confidence: number | undefined,
  t: (key: string) => string,
): { label: string; variant: 'secondary' | null } | null {
  if (!confidence) return null
  if (isStrongMatch(confidence)) return { label: t('picker_strong_match'), variant: null }
  return { label: t('picker_likely_match'), variant: 'secondary' }
}

/**
 * The description and the marks after it. The description is what tells two
 * verifikat apart, so it wraps and is never cut. On a phone the columns before
 * it fill the row, so it takes the line below them.
 */
const DESCRIPTION_CELL = 'flex min-w-0 basis-full items-baseline sm:flex-1 sm:basis-0'

/**
 * A posted journal entry line on a cash account (e.g. 1930) not yet linked to
 * any bank transaction: a candidate for manual reconciliation. Mirrors the
 * `UnlinkedGLLine` returned by GET /api/reconciliation/bank/unmatched-entries.
 *
 * Defined here (not imported from lib/reconciliation/bank-reconciliation) so the
 * client bundle never pulls in that module's server-only dependencies (event
 * bus, match-log). The optional `confidence` is attached when the endpoint
 * ranks candidates for a specific transaction.
 */
export interface UnlinkedGLLine {
  line_id: string
  journal_entry_id: string
  debit_amount: number
  credit_amount: number
  line_description: string | null
  entry_date: string
  voucher_number: number
  voucher_series: string
  entry_description: string
  source_type: string
  confidence?: number
  /** How many bank transactions already settle this entry on the account being
   *  matched (links on OTHER cash accounts, e.g. a transfer's outgoing leg,
   *  don't count). > 0 means the voucher is already matched on this account:
   *  surfaced (behind the "visa matchade" opt-in) so a second/third
   *  transaction can be attached to it (N:1). */
  linked_transaction_count?: number
}

interface MatchPickerProps {
  glLines: UnlinkedGLLine[]
  disabled?: boolean
  placeholder?: string
  /**
   * Multi-select (1:N: one bank row explained by several verifikat):
   * `selectedIds` are the picked entries and `onToggle` flips one. Every
   * picked verifikat renders as a removable chip above the search box and the
   * list stays open with the picked rows marked, so the next one is one click
   * away.
   */
  selectedIds: readonly string[]
  onToggle: (journalEntryId: string) => void
}

/**
 * Inline combobox for choosing a journal entry to match a bank transaction
 * against. The native <select> couldn't be searched, and the unmatched-GL list
 * routinely runs to hundreds of rows (historical SIE imports), so the old UX
 * forced users to scroll a giant unsorted dropdown. This picker filters by
 * voucher number, date, amount or description as the user types, and renders
 * the selected verifikationer as removable chips.
 *
 * The candidate list lives in normal document flow (always visible below the
 * search box), never as an absolutely-positioned overlay: inside a Dialog or
 * any `overflow-y-auto` container an absolute dropdown is clipped at the
 * container's edge (the "klipper i dialogerna" bug).
 */
export function MatchVerifikationPicker({
  glLines,
  disabled,
  placeholder,
  selectedIds,
  onToggle,
}: MatchPickerProps) {
  const t = useTranslations('reconciliation')
  const [search, setSearch] = useState('')

  // Chips, in pick order, one per verifikat (a verifikat with two lines on the
  // account is still one pick).
  const pickedLines = useMemo(() => {
    return selectedIds.flatMap((id) => {
      const line = glLines.find((l) => l.journal_entry_id === id)
      return line ? [line] : []
    })
  }, [glLines, selectedIds])
  const pickedSet = useMemo(() => new Set(selectedIds), [selectedIds])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    const base = q.length === 0
      ? glLines
      : glLines.filter((line) => matchesVoucherSearch({ ...line, voucher: formatVoucher(line) }, q))
    return base.slice(0, 25)
  }, [search, glLines])

  function renderChip(line: UnlinkedGLLine, onRemove: () => void) {
    const amount = line.debit_amount > 0 ? line.debit_amount : -line.credit_amount
    // Suppress the match-strength badge on an already-matched verifikat so a
    // green "Stark träff" can't visually encourage an accidental double-match:
    // "Redan matchad" is the signal that matters there (N:1 stays opt-in).
    const strength =
      (line.linked_transaction_count ?? 0) > 0 ? null : confidenceMark(line.confidence, t)
    return (
      <div className="flex flex-wrap items-center gap-x-2 rounded-lg bg-secondary/40 px-3 py-2 text-sm bg-control shadow-raised sm:flex-nowrap">
        <span className="font-mono text-xs shrink-0">{formatVoucher(line)}</span>
        <span className="text-muted-foreground shrink-0 tabular-nums">{formatDate(line.entry_date)}</span>
        <span className="tabular-nums shrink-0">{formatCurrency(amount)}</span>
        <span className={cn(DESCRIPTION_CELL, 'order-last gap-2 sm:order-none')}>
          <span className="min-w-0 flex-1 break-words text-muted-foreground">{line.entry_description}</span>
          {strength && (
            strength.variant ? (
              <Badge variant={strength.variant} className="shrink-0 text-xs">
                {strength.label}
              </Badge>
            ) : (
              <span className="shrink-0 text-xs text-muted-foreground">{strength.label}</span>
            )
          )}
          {(line.linked_transaction_count ?? 0) > 0 && (
            <Badge variant="secondary" className="shrink-0 text-xs">
              {t('picker_already_matched')}
            </Badge>
          )}
        </span>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="ml-auto shrink-0"
          onClick={onRemove}
          disabled={disabled}
          aria-label={t('picker_deselect')}
        >
          <XMarkIcon className="h-4 w-4" />
        </Button>
      </div>
    )
  }

  function pick(line: UnlinkedGLLine) {
    // The search stays: the next verifikat of a split usually matches the
    // same filter (same day, same payer prefix).
    onToggle(line.journal_entry_id)
  }

  const listContent =
    filtered.length === 0 ? (
      <div className="px-3 py-4 text-sm text-muted-foreground text-center">
        {t('picker_no_match', { search })}
      </div>
    ) : (
      <div className="max-h-72 overflow-y-auto">
        {filtered.map((line) => {
          const amount = line.debit_amount > 0 ? line.debit_amount : -line.credit_amount
          const strength =
            (line.linked_transaction_count ?? 0) > 0 ? null : confidenceMark(line.confidence, t)
          const picked = pickedSet.has(line.journal_entry_id)
          return (
            <button
              key={line.line_id}
              type="button"
              className={cn(
                'flex w-full flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-left text-sm transition-colors hover:bg-secondary/60 focus:bg-secondary/60 focus:outline-none sm:flex-nowrap',
                picked && 'bg-secondary/40',
              )}
              aria-pressed={picked}
              onMouseDown={(e) => {
                // mousedown beats blur: without this the popover closes
                // before the click registers when the user has tabbed
                // through and uses keyboard.
                e.preventDefault()
              }}
              onClick={() => pick(line)}
            >
              <span className="w-4 shrink-0" aria-hidden>
                {picked && <CheckIcon className="h-3.5 w-3.5" />}
              </span>
              <span className="font-mono text-xs shrink-0 w-12">{formatVoucher(line)}</span>
              <span className="text-muted-foreground shrink-0 tabular-nums w-24">{formatDate(line.entry_date)}</span>
              <span className="tabular-nums shrink-0 w-24 text-right">{formatCurrency(amount)}</span>
              <span className={cn(DESCRIPTION_CELL, 'gap-3 pl-7 sm:pl-0')}>
                <span className="min-w-0 flex-1 break-words text-muted-foreground">
                  {line.line_description || line.entry_description}
                </span>
                {strength && (
                  strength.variant ? (
                    <Badge variant={strength.variant} className="shrink-0 text-xs">
                      {strength.label}
                    </Badge>
                  ) : (
                    <span className="shrink-0 text-xs text-muted-foreground">{strength.label}</span>
                  )
                )}
                {(line.linked_transaction_count ?? 0) > 0 && (
                  <Badge variant="secondary" className="shrink-0 text-xs">
                    {t('picker_matched')}
                  </Badge>
                )}
              </span>
            </button>
          )
        })}
        {glLines.length > filtered.length && (
          <div className="px-3 py-2 text-xs text-muted-foreground border-t-hairline bg-secondary/30">
            {t('picker_showing', { shown: filtered.length, total: glLines.length })}
          </div>
        )}
      </div>
    )

  const searchBox = (
    <div className="relative">
      <MagnifyingGlassIcon className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
      <Input
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={placeholder ?? t('picker_placeholder')}
        disabled={disabled}
        className="pl-9"
      />
    </div>
  )

  // The picks so far, each removable, above the search.
  const chips =
    pickedLines.length > 0 ? (
      <div className="space-y-1.5">
        {pickedLines.map((line) => (
          <div key={line.journal_entry_id}>
            {renderChip(line, () => onToggle(line.journal_entry_id))}
          </div>
        ))}
      </div>
    ) : null

  // The list lives in normal flow so it can never be clipped by a scroll
  // container (Dialog). The enclosing modal scrolls if the whole thing is tall.
  return (
    <div className="space-y-2">
      {chips}
      {searchBox}
      <div className="overflow-hidden bg-popover">
        {listContent}
      </div>
    </div>
  )
}
