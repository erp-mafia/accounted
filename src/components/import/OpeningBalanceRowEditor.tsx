'use client'

import { useState, useMemo, useCallback, useRef, useEffect } from 'react'
import { useTranslations } from 'next-intl'
import { ImportNotices } from '@/components/import/ImportNotices'
import { makeNotice } from '@/lib/import/notices'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { openingBalanceAmountText, openingBalanceDraftAmount } from '@/lib/import/opening-balance/amount-draft'
import Fuse, { type IFuseOptions } from 'fuse.js'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { AnchoredDropdownPanel } from '@/components/bookkeeping/AnchoredDropdownPanel'
import { useAnchoredDropdown } from '@/components/bookkeeping/use-anchored-dropdown'
import { openingDifferenceAccount } from '@/components/import/opening-difference-account'
import { ExclamationTriangleIcon, PlusIcon, ScaleIcon, TrashIcon } from '@/components/icons'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { cn, formatAmount, formatCurrency } from '@/lib/utils'
import { TOTAL_TD_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { getBasLoaded, getBasLoadedByNumber } from '@/lib/bookkeeping/bas-lazy'
import { useBasReference } from '@/lib/bookkeeping/use-bas-reference'
import type { BASReferenceAccount } from '@/lib/bookkeeping/bas-reference'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'

export interface EditableRow {
  id: string
  account_number: string
  account_name: string
  debit_amount: number
  credit_amount: number
  validation_errors: string[]
  bas_match: string | null
}

export interface OpeningBalanceEditorState {
  rows: EditableRow[]
  totals: { debit: number; credit: number; diff: number; isBalanced: boolean }
  /** Balanced, no row errors, and at least two lines: safe to book/correct. */
  canSubmit: boolean
}

interface OpeningBalanceRowEditorProps {
  /** Seed rows. Read once on mount (later prop changes are ignored: remount
   *  via `key` or a conditional render to reset the grid). */
  initialRows: EditableRow[]
  /** Rows of one account become one row when the grid opens. False keeps them as
   *  they are: a debit and a credit row merged into one is a row with both
   *  sides, which the server refuses. */
  mergeAccounts?: boolean
  /** Mark class 0 and 9 accounts too, as the booking of rows entered by hand
   *  refuses them (balanceSheetOnly in lib/import/opening-balance/service.ts). */
  balanceSheetOnly?: boolean
  /** Fires whenever rows / totals / validity change. Held in a ref internally,
   *  so it does NOT need to be referentially stable: passing an inline arrow
   *  is safe and will not cause an update-loop. */
  onChange: (state: OpeningBalanceEditorState) => void
}

// Balance-sheet accounts (class 1-2) drive the primary suggestions; numeric
// queries fall back to the full chart. The chart is a lazily loaded chunk
// (lib/bookkeeping/bas-lazy.ts): the indexes are built on first use after
// it has arrived, and the suggestion list is empty until then.
const FUSE_OPTIONS: IFuseOptions<BASReferenceAccount> = {
  keys: ['account_number', 'account_name'],
  threshold: 0.3,
  includeScore: true,
}

let fuseInstance: Fuse<BASReferenceAccount> | null = null
function getFuse(): Fuse<BASReferenceAccount> | null {
  const chart = getBasLoaded()
  if (!chart) return null
  if (!fuseInstance) fuseInstance = new Fuse(chart, FUSE_OPTIONS)
  return fuseInstance
}

let balanceFuseInstance: Fuse<BASReferenceAccount> | null = null
function getBalanceFuse(): Fuse<BASReferenceAccount> | null {
  const chart = getBasLoaded()
  if (!chart) return null
  if (!balanceFuseInstance) {
    balanceFuseInstance = new Fuse(
      chart.filter((a) => a.account_class === 1 || a.account_class === 2),
      FUSE_OPTIONS,
    )
  }
  return balanceFuseInstance
}

/** Room for account number and name: the field itself is four digits wide. */
const SUGGESTIONS_MIN_WIDTH = 384
const NO_SUGGESTIONS: BASReferenceAccount[] = []

type AmountField = 'debit_amount' | 'credit_amount'

let idCounter = 0
function generateId() {
  return `row_${++idCounter}_${Date.now()}`
}

// Defense-in-depth dedup: if a seed source ever leaks duplicate accounts,
// collapse them before the user sees them. Union validation_errors so a
// warning surfaced only on the later row isn't silently dropped on merge.
// Rows on opposite sides, as a sole trader's 2010 and the öre a difference put
// beside it, are netted: the books refuse a row with both a debit and a credit.
// Two that cancel out leave no row.
function dedupeRows(initialRows: EditableRow[]): EditableRow[] {
  const byAccount = new Map<string, EditableRow>()
  for (const r of initialRows) {
    const key = r.account_number.replace(/\D/g, '')
    const existing = byAccount.get(key)
    if (existing) {
      const net = lineBalance([existing, r]).difference
      if (net === 0) {
        byAccount.delete(key)
        continue
      }
      existing.debit_amount = Math.max(net, 0)
      existing.credit_amount = Math.max(-net, 0)
      if (!existing.account_name && r.account_name) existing.account_name = r.account_name
      if (r.validation_errors?.length) {
        const seen = new Set(existing.validation_errors)
        for (const err of r.validation_errors) {
          if (!seen.has(err)) existing.validation_errors.push(err)
        }
      }
      continue
    }
    byAccount.set(key, {
      id: r.id || generateId(),
      account_number: r.account_number,
      account_name: r.account_name,
      debit_amount: r.debit_amount,
      credit_amount: r.credit_amount,
      validation_errors: [...r.validation_errors],
      bas_match: r.bas_match,
    })
  }
  return Array.from(byAccount.values())
}

/**
 * A row's account number and its suggestions. The table scrolls sideways and
 * would cut the list off, so the list floats over it from this field.
 */
function AccountNumberField({
  value,
  suggestions,
  onChange,
  onFocus,
  onBlur,
  onSelect,
}: {
  value: string
  /** Empty while another row is being typed in. */
  suggestions: BASReferenceAccount[]
  onChange: (value: string) => void
  onFocus: () => void
  onBlur: () => void
  onSelect: (account: BASReferenceAccount) => void
}) {
  const fieldRef = useRef<HTMLDivElement>(null)
  const isOpen = suggestions.length > 0
  const dropdown = useAnchoredDropdown(fieldRef, isOpen, SUGGESTIONS_MIN_WIDTH)
  return (
    <div ref={fieldRef}>
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
        onFocus={onFocus}
        onBlur={onBlur}
        placeholder="1930"
        className="h-8 font-mono tabular-nums w-20"
        maxLength={4}
      />
      {isOpen && (
        <AnchoredDropdownPanel dropdown={dropdown}>
          {suggestions.map((item) => (
            <button
              key={item.account_number}
              type="button"
              className="flex items-baseline gap-2 w-full px-3 py-1.5 text-left text-sm hover:bg-secondary/60 transition-colors"
              onMouseDown={(e) => {
                e.preventDefault()
                onSelect(item)
              }}
            >
              <span className="font-mono text-muted-foreground tabular-nums">{item.account_number}</span>
              <span className="min-w-0 break-words">{item.account_name}</span>
            </button>
          ))}
        </AnchoredDropdownPanel>
      )}
    </div>
  )
}

/**
 * The opening-balance line grid: editable account / debet / kredit rows with
 * BAS autocomplete, a live debit-credit balance check, blocking of resultat-
 * konton (class 3-8), and a button that evens out sub-1-SEK drift on the
 * account the company's legal form closes its year to.
 *
 * Stateless about WHY it's editing: the wizard seeds it from a parsed file,
 * the verifikat correction dialog seeds it from the booked IB's lines. Both
 * read the current rows + validity through `onChange`.
 */
export default function OpeningBalanceRowEditor({
  initialRows,
  mergeAccounts = true,
  balanceSheetOnly = false,
  onChange,
}: OpeningBalanceRowEditorProps) {
  const [rows, setRows] = useState<EditableRow[]>(() => (mergeAccounts ? dedupeRows(initialRows) : initialRows))
  const [activeAutocomplete, setActiveAutocomplete] = useState<string | null>(null)
  const [autocompleteQuery, setAutocompleteQuery] = useState('')
  const [amountDraft, setAmountDraft] = useState<{ rowId: string; field: AmountField; text: string } | null>(null)
  const t = useTranslations('import')
  const tCommon = useTranslations('common')
  const entityType = useCompanyOptional()?.company?.entity_type
  const differenceAccount = useMemo(() => openingDifferenceAccount(entityType), [entityType])

  // Hold onChange in a ref so an unstable (inline) callback identity can't
  // retrigger the notifying effect below. Synced after each commit rather than
  // during render (react-hooks/refs: refs must not be written while rendering).
  const onChangeRef = useRef(onChange)
  useEffect(() => {
    onChangeRef.current = onChange
  })

  const totals = useMemo(() => {
    const { totalDebit: debit, totalCredit: credit, difference: diff } = lineBalance(rows)
    return { debit, credit, diff, isBalanced: diff === 0 }
  }, [rows])

  const hasErrors = useMemo(() => {
    return rows.some((r) => {
      if (!ACCOUNT_NUMBER_RE.test(r.account_number)) return true
      if (r.debit_amount === 0 && r.credit_amount === 0) return true
      if (r.validation_errors.length > 0) return true
      return false
    })
  }, [rows])

  const canSubmit = totals.isBalanced && !hasErrors && rows.length >= 2

  // Push state up via the ref so an unstable `onChange` identity can't retrigger
  // this effect. Memoised `totals` means it only fires when the user actually
  // edits a row, never in a loop.
  useEffect(() => {
    onChangeRef.current({ rows, totals, canSubmit })
  }, [rows, totals, canSubmit])

  const basReady = useBasReference()
  const autocompleteResults = useMemo(() => {
    if (!autocompleteQuery || autocompleteQuery.length < 1) return []
    const isNumeric = /^\d+$/.test(autocompleteQuery)
    const fuse = isNumeric ? getFuse() : getBalanceFuse()
    if (!fuse) return []
    return fuse.search(autocompleteQuery, { limit: 8 }).map((r) => r.item)
  // basReady re-runs the search once the chart chunk has arrived.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autocompleteQuery, basReady])

  const updateRow = useCallback((id: string, updates: Partial<EditableRow>) => {
    setRows((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r
        const updated = { ...r, ...updates }

        // Re-validate
        const errors: string[] = []
        if (!ACCOUNT_NUMBER_RE.test(updated.account_number)) {
          errors.push('Ogiltigt kontonummer')
        }
        const cls = parseInt(updated.account_number.charAt(0), 10)
        if (cls >= 3 && cls <= 8) {
          errors.push(`Resultatkonto (klass ${cls})`)
        }
        if (balanceSheetOnly && (cls === 0 || cls === 9)) {
          errors.push(t('ob_editor_not_balance_sheet', { cls }))
        }
        updated.validation_errors = errors

        return updated
      }),
    )
  }, [balanceSheetOnly, t])

  const deleteRow = useCallback((id: string) => {
    setRows((prev) => prev.filter((r) => r.id !== id))
  }, [])

  const addRow = useCallback(() => {
    setRows((prev) => [
      ...prev,
      {
        id: generateId(),
        account_number: '',
        account_name: '',
        debit_amount: 0,
        credit_amount: 0,
        validation_errors: ['Ogiltigt kontonummer'],
        bas_match: null,
      },
    ])
  }, [])

  const selectAutocompleteItem = useCallback(
    (rowId: string, account: BASReferenceAccount) => {
      updateRow(rowId, {
        account_number: account.account_number,
        account_name: account.account_name,
        bas_match: account.account_name,
      })
      setActiveAutocomplete(null)
      setAutocompleteQuery('')
    },
    [updateRow],
  )

  const handleAutoBalance = useCallback(() => {
    if (!differenceAccount) return
    if (Math.abs(totals.diff) > 1) return // Only auto-balance ≤ 1 SEK
    if (totals.isBalanced) return

    const adjustmentRow: EditableRow = {
      id: generateId(),
      account_number: differenceAccount.closing,
      account_name: differenceAccount.closingName,
      debit_amount: totals.diff > 0 ? 0 : Math.abs(totals.diff),
      credit_amount: totals.diff > 0 ? totals.diff : 0,
      validation_errors: [],
      bas_match: differenceAccount.closingName,
    }
    setRows((prev) => [...prev, adjustmentRow])
  }, [totals, differenceAccount])

  // Double-click a debit or credit field to fill the amount that makes the
  // difference zero, as the verifikat form does (handleFillBalance): the
  // difference of every other row, when it is short on this side. Nothing
  // happens when it is short on the other side or there is none. A figure on
  // one side clears the other.
  const fillDifference = (row: EditableRow, field: AmountField) => {
    const { difference } = lineBalance(rows.filter((r) => r.id !== row.id))
    const fill = field === 'debit_amount' ? -difference : difference
    if (fill <= 0) return
    setAmountDraft(null)
    updateRow(row.id, field === 'debit_amount' ? { debit_amount: fill, credit_amount: 0 } : { credit_amount: fill, debit_amount: 0 })
  }

  // The field being typed in shows the typed text untouched; the row carries
  // the amount parsed from it. Writing the parsed number back as the text ate
  // a trailing decimal mark and a leading zero on every keystroke (crm#1836).
  const amountInput = (row: EditableRow, field: AmountField, label: string) => {
    const typing = amountDraft?.rowId === row.id && amountDraft.field === field
    return (
      <Input
        inputMode="decimal"
        aria-label={label}
        title={t('ob_fill_difference_tooltip')}
        value={typing ? amountDraft.text : openingBalanceAmountText(row[field])}
        onChange={(e) => {
          const text = e.target.value
          setAmountDraft({ rowId: row.id, field, text })
          updateRow(row.id, { [field]: openingBalanceDraftAmount(text) })
        }}
        onDoubleClick={() => fillDifference(row, field)}
        onBlur={() => setAmountDraft(null)}
        placeholder="0,00"
        className="h-8 text-right tabular-nums w-28"
      />
    )
  }

  return (
    <div className="space-y-4">
      {/* Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th className={cn(VTH_CLASS, 'w-28')}>{t('ob_editor_col_account')}</th>
              <th className={VTH_CLASS}>{t('ob_editor_col_name')}</th>
              <th className={cn(VTH_CLASS, 'text-right w-32')}>{t('ob_editor_col_debit')}</th>
              <th className={cn(VTH_CLASS, 'text-right w-32')}>{t('ob_editor_col_credit')}</th>
              <th className={cn(VTH_CLASS, 'w-10 pr-0')} />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.id}
                className={cn(
                  'border-b-hairline last:border-0',
                  row.validation_errors.length > 0 && 'bg-destructive/5',
                )}
              >
                <td className={VTD_CLASS}>
                  <AccountNumberField
                    value={row.account_number}
                    suggestions={activeAutocomplete === row.id ? autocompleteResults : NO_SUGGESTIONS}
                    onChange={(val) => {
                      // The old name goes with the old number: the name cell
                      // looks up the one that was typed.
                      updateRow(row.id, { account_number: val, account_name: '' })
                      setActiveAutocomplete(row.id)
                      setAutocompleteQuery(val)
                    }}
                    onFocus={() => {
                      setActiveAutocomplete(row.id)
                      setAutocompleteQuery(row.account_number)
                    }}
                    // Only this row's list: the field that took the focus may
                    // be another row's, with its own list just opened.
                    onBlur={() => setActiveAutocomplete((active) => (active === row.id ? null : active))}
                    onSelect={(account) => selectAutocompleteItem(row.id, account)}
                  />
                </td>
                <td className={VTD_CLASS}>
                  <div className="flex items-center gap-2">
                    {/* Looked up here, not when typed: the chart may arrive after the number. */}
                    <span className="text-sm truncate max-w-xs">
                      {row.account_name || getBasLoadedByNumber(row.account_number)?.account_name}
                    </span>
                    {row.validation_errors.length > 0 && (
                      <span
                        className="text-destructive shrink-0"
                        title={row.validation_errors.join(', ')}
                      >
                        <ExclamationTriangleIcon className="h-3.5 w-3.5" />
                      </span>
                    )}
                  </div>
                </td>
                <td className={VTD_CLASS}>{amountInput(row, 'debit_amount', t('ob_editor_col_debit'))}</td>
                <td className={VTD_CLASS}>{amountInput(row, 'credit_amount', t('ob_editor_col_credit'))}</td>
                <td className={cn(VTD_CLASS, 'pr-0')}>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => deleteRow(row.id)}
                    aria-label={tCommon('delete')}
                  >
                    <TrashIcon className="h-4 w-4 text-muted-foreground" />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td className={TOTAL_TD_CLASS} colSpan={2}>
                {t('ob_editor_total')}
              </td>
              <td className={cn(TOTAL_TD_CLASS, 'text-right tabular-nums')}>
                {formatAmount(totals.debit)}
              </td>
              <td className={cn(TOTAL_TD_CLASS, 'text-right tabular-nums')}>
                {formatAmount(totals.credit)}
              </td>
              <td className={cn(TOTAL_TD_CLASS, 'pr-0')} />
            </tr>
            {!totals.isBalanced && (
              <tr className="text-destructive">
                <td className="py-1 pr-4 text-sm" colSpan={2}>
                  {t('ob_editor_difference')}
                </td>
                <td className="py-1 pr-4 text-right tabular-nums text-sm" colSpan={2}>
                  {formatCurrency(totals.diff)}
                </td>
                <td />
              </tr>
            )}
          </tfoot>
        </table>
      </div>

      {/* Actions row */}
      <div className="flex items-center gap-2">
        <Button variant="outline" onClick={addRow}>
          <PlusIcon className="h-4 w-4" />
          {t('ob_editor_add_row')}
        </Button>
        {differenceAccount && !totals.isBalanced && Math.abs(totals.diff) <= 1 && Math.abs(totals.diff) >= 0.01 && (
          <Button variant="outline" onClick={handleAutoBalance}>
            <ScaleIcon className="h-4 w-4" />
            {t('ob_editor_round', {
              amount: `${totals.diff > 0 ? '+' : ''}${formatAmount(totals.diff)}`,
              account: differenceAccount.closing,
            })}
          </Button>
        )}
      </div>

      {/* Warnings */}
      {!totals.isBalanced && Math.abs(totals.diff) > 1 && (
        <ImportNotices
          notices={[
            makeNotice('ob_editor_unbalanced', 'action', {
              diff: formatCurrency(totals.diff),
            }),
          ]}
        />
      )}
    </div>
  )
}
