'use client'

import { useState, type ComponentProps, type ReactNode } from 'react'
import { useLocale } from 'next-intl'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import { AccountNumber } from '@/components/ui/account-number'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn, formatAmount } from '@/lib/utils'
import { konteringAmountText, konteringAmountValue, negativeAmountMove } from '@/lib/bookkeeping/kontering-amount-entry'
import { KONTERING_EXTRA_CONTAINER_CLASS, KONTERING_ICON_WIDTH_CLASS, konteringGridColumns } from '@/components/bookkeeping/kontering-grid'
import { PlusIcon, TrashIcon } from '@/components/icons'
import type { BASAccount } from '@/types'
import type { SearchableAccount } from '@/lib/bookkeeping/account-search'

/** One editable konteringsrad: the amounts stay the strings the user typed. */
export interface KonteringEditorLine {
  account_number: string
  debit_amount: string
  credit_amount: string
  line_description?: string
}

export interface KonteringEditorLabels {
  account: string
  /** Present when the editor shows a description column. */
  description?: string
  /** The description input's placeholder; defaults to the column name. */
  descriptionPlaceholder?: string
  debit: string
  credit: string
  addRow: string
  removeRow: string
}

export type KonteringAmountField = 'debit_amount' | 'credit_amount'

/** What a caller may add to an amount input: its keyboard and fill-in flow, and its placeholder. */
export type KonteringAmountInputExtras = Pick<
  ComponentProps<typeof Input>,
  'onKeyDown' | 'onFocus' | 'onDoubleClick' | 'title' | 'placeholder'
>

/** A row a line generates (e.g. its momskod's moms rows): shown, never edited. */
export interface KonteringReadOnlyLine {
  account_number: string
  line_description: string
  debit_amount: string
  credit_amount: string
}

/**
 * One amount field. It is a text field, not a number field: Chrome reads a
 * number field by the browser's own language, not the page's, so in an
 * English Chrome "100,50" became 10050 and the verifikat would not balance,
 * or balanced on a hundred times the amount (PH 305). The line keeps the dot
 * string a number field handed over (konteringAmountValue), so no reader of
 * the lines changes. What the person types stays as typed while they type;
 * once the field is left, and for a value set from outside (a proposal, a
 * fill, a minus figure moved to the other side), it shows the figure the
 * line holds, to the öre, with the language's decimal mark. Text that is not
 * an amount stays, marked invalid, and counts as no figure.
 */
function KonteringAmountInput({
  value,
  onValueChange,
  onBlur,
  ...props
}: Omit<ComponentProps<typeof Input>, 'type' | 'value' | 'onChange'> & {
  value: string
  onValueChange: (value: string) => void
}) {
  const decimal = useLocale().startsWith('sv') ? ',' : '.'
  const [typed, setTyped] = useState<{ text: string; value: string } | null>(null)
  const current = typed && typed.value === value ? typed : null
  const refused = current !== null && current.value === '' && current.text.trim() !== ''
  return (
    <Input
      {...props}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      aria-invalid={refused || undefined}
      value={current ? current.text : konteringAmountText(value, decimal)}
      onChange={(e) => {
        const next = konteringAmountValue(e.target.value, decimal)
        setTyped({ text: e.target.value, value: next })
        onValueChange(next)
      }}
      onBlur={(e) => {
        if (current && !refused) setTyped(null)
        onBlur?.(e)
      }}
    />
  )
}

interface KonteringLinesEditorProps {
  lines: readonly KonteringEditorLine[]
  accounts: BASAccount[]
  /** The BAS catalogue, for accounts the company has not activated yet. */
  catalog?: SearchableAccount[]
  notActivatedLabel?: string
  /** The account name shown under a picked account. */
  accountName?: (accountNumber: string) => string | undefined
  /** The account name sits inside the field after the number instead, so every row keeps one height. */
  accountNameInline?: boolean
  onAccountChange: (index: number, accountNumber: string) => void
  onAmountChange: (index: number, field: 'debit_amount' | 'credit_amount', value: string) => void
  /** Shows the description column; leave it out for account-and-amount rows. */
  onDescriptionChange?: (index: number, value: string) => void
  /** The description column as text the row shows instead of an input. */
  renderDescription?: (index: number) => ReactNode
  onAdd: () => void
  onRemove: (index: number) => void
  onCreateAccount?: (index: number, prefill: string) => void
  /** A row cannot be removed while the editor holds this many or fewer. */
  minLines?: number
  /** Locks the account pickers, e.g. while the chart is loading. */
  accountsDisabled?: boolean
  /**
   * Column heads above the rows on wide screens, and a label over each
   * amount on narrow ones. Without them the amounts carry their name as the
   * placeholder.
   */
  header?: boolean
  labels: KonteringEditorLabels
  /** The account picker's input per row, for the caller's focus flow. */
  accountInputRef?: (index: number, el: HTMLInputElement | null) => void
  /** A full account number was committed in the row's picker. */
  onAccountCommit?: (index: number) => void
  /** The amount inputs per row, for the caller's focus flow. */
  amountInputRef?: (index: number, field: KonteringAmountField, el: HTMLInputElement | null) => void
  amountInputProps?: (index: number, field: KonteringAmountField) => KonteringAmountInputExtras
  onDescriptionKeyDown?: (index: number) => ComponentProps<typeof Input>['onKeyDown']
  /** Under the description input: badges that belong to the row. */
  renderDescriptionExtra?: (index: number) => ReactNode
  /** Under the account picker: badges that belong to the row, for an editor without a description column. */
  renderAccountExtra?: (index: number) => ReactNode
  /** One read-only column after the amounts, e.g. the account's saldo. */
  extraColumn?: { label: string; render: (index: number) => ReactNode }
  /**
   * Row controls placed before the remove button: at most two, an icon button
   * and the word "Moms", the width the column keeps on every row
   * (kontering-grid.ts).
   */
  renderRowActions?: (index: number) => ReactNode
  /** Rows a line generates, listed under it in the same columns. */
  readOnlyLines?: (index: number) => { title?: string; lines: readonly KonteringReadOnlyLine[] } | undefined
  /** The sum row under the lines. */
  totals?: { label: string; debit: ReactNode; credit: ReactNode; amountClassName?: string }
  /** Buttons beside "add row". */
  toolbar?: ReactNode
}

/**
 * The konteringsrader of a booking dialog, rendered once: one grid that
 * stacks on a phone and lays the cells out in columns from `sm`. The
 * dialogs that used to mount a phone card list and a desktop table at the
 * same time (two account pickers per row) and the two correction dialogs'
 * copies of the same grid all use this.
 *
 * The DOM order is the tab order on every width: account, description,
 * debit, credit, remove. On a phone the remove button is placed beside the
 * account by the grid, not moved in the DOM.
 */
export function KonteringLinesEditor({
  lines,
  accounts,
  catalog,
  notActivatedLabel,
  accountName,
  accountNameInline = false,
  onAccountChange,
  onAmountChange,
  onDescriptionChange,
  renderDescription,
  onAdd,
  onRemove,
  onCreateAccount,
  minLines = 2,
  accountsDisabled = false,
  header = true,
  labels,
  accountInputRef,
  onAccountCommit,
  amountInputRef,
  amountInputProps,
  onDescriptionKeyDown,
  renderDescriptionExtra,
  renderAccountExtra,
  extraColumn,
  renderRowActions,
  readOnlyLines,
  totals,
  toolbar,
}: KonteringLinesEditorProps) {
  const withDescription = onDescriptionChange !== undefined || renderDescription !== undefined
  const columns = konteringGridColumns(withDescription, extraColumn !== undefined, renderRowActions !== undefined)
  // The cells a sum or a generated row leaves empty after the amounts: the
  // extra column's only where it has a track (a wide editor, kontering-grid.ts).
  const trailingCells = (
    <>
      {extraColumn && <span className="hidden @3xl:block" />}
      <span className="hidden sm:block" />
    </>
  )

  const amountInput = (index: number, field: KonteringAmountField, label: string) => (
    <div className="min-w-0 space-y-1 sm:space-y-0">
      {header && (
        <label htmlFor={`kontering-${index}-${field}`} className="block text-xs text-muted-foreground sm:hidden">
          {label}
        </label>
      )}
      <KonteringAmountInput
        id={`kontering-${index}-${field}`}
        placeholder={header ? '0,00' : label}
        aria-label={label}
        value={lines[index][field]}
        onValueChange={(value) => onAmountChange(index, field, value)}
        onBlur={() => {
          // Both sides are written as positive figures: a minus figure is
          // the same figure on the other side, moved when the field is left.
          const move = negativeAmountMove(field, lines[index][field])
          if (!move) return
          onAmountChange(index, field, '')
          onAmountChange(index, move.side, move.value)
        }}
        className="tabular-nums text-right"
        ref={amountInputRef ? (el) => amountInputRef(index, field, el) : undefined}
        {...amountInputProps?.(index, field)}
      />
    </div>
  )

  // A narrow editor gives the saldo a line of its own under the row, labelled
  // as on a phone, and none when there is nothing to show (no account yet); a
  // wide one, its own column, empty or not, so the columns stay aligned.
  const extraCell = (column: NonNullable<KonteringLinesEditorProps['extraColumn']>, index: number) => {
    const value = column.render(index)
    return (
      <div
        className={cn(
          'col-span-2 flex items-baseline justify-end gap-1 text-xs tabular-nums text-muted-foreground sm:order-last sm:col-[1/-2] @3xl:order-none @3xl:col-span-1 @3xl:block @3xl:self-center @3xl:text-right @3xl:text-sm',
          value == null && 'hidden @3xl:block',
        )}
      >
        {header && <span className="@3xl:hidden">{column.label}</span>}
        {value}
      </div>
    )
  }

  const readOnlyRows = (index: number) => {
    const generated = readOnlyLines?.(index)
    if (!generated || generated.lines.length === 0) return null
    return (
      <div className="col-span-2 space-y-1 text-xs text-muted-foreground sm:col-span-full" title={generated.title}>
        {generated.lines.map((line, gi) => (
          <div key={gi} className={cn('grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:items-center', columns)}>
            <span className="min-w-0 truncate sm:pl-3">
              <AccountNumber number={line.account_number} size="sm" />
              <span className="sm:hidden"> {line.line_description}</span>
            </span>
            {withDescription && <span className="hidden min-w-0 truncate sm:block">{line.line_description}</span>}
            {/* translate="no": a translated page would keep a figure's old value once React updates it.
                The side label is keyed by its side, so a line that changes side gets a new label node,
                which the translation reads afresh. */}
            <span className="text-right tabular-nums sm:hidden">
              <span key={line.debit_amount ? 'debit' : 'credit'}>{line.debit_amount ? labels.debit : labels.credit}</span>{' '}
              <span translate="no">{formatAmount(parseFloat(line.debit_amount || line.credit_amount))}</span>
            </span>
            <span translate="no" className="hidden text-right tabular-nums sm:block">
              {line.debit_amount ? formatAmount(parseFloat(line.debit_amount)) : ''}
            </span>
            <span translate="no" className="hidden text-right tabular-nums sm:block">
              {line.credit_amount ? formatAmount(parseFloat(line.credit_amount)) : ''}
            </span>
            {trailingCells}
          </div>
        ))}
      </div>
    )
  }

  return (
    <div
      // Plain Enter in the rows stays the editor's own: a dialog's Enter never books from here (components/ui/dialog-keyboard.ts).
      data-kontering-lines=""
      className={cn('space-y-2', KONTERING_ICON_WIDTH_CLASS, extraColumn && KONTERING_EXTRA_CONTAINER_CLASS)}
    >
      {header && (
        <div
          aria-hidden="true"
          className={cn('hidden gap-2 px-1 text-xs font-medium text-muted-foreground sm:grid', columns)}
        >
          <span>{labels.account}</span>
          {withDescription && <span>{labels.description}</span>}
          <span className="text-right">{labels.debit}</span>
          <span className="text-right">{labels.credit}</span>
          {extraColumn && <span className="text-right @max-3xl:hidden">{extraColumn.label}</span>}
          <span />
        </div>
      )}

      {lines.map((line, index) => (
        <div
          key={index}
          // The row's account names the figure it books, for an underlag shown
          // beside the editor (components/bookkeeping/BookingFigures.tsx).
          data-kontering-account={line.account_number || undefined}
          className={cn(
            'grid grid-cols-[minmax(0,1fr)_auto] gap-2 border-b-hairline pb-3 last:border-0 sm:items-start sm:border-0 sm:pb-0',
            columns,
          )}
        >
          {/* min-w-0: without it the combobox refuses to shrink below its
              content and overflows the dialog. */}
          <div className="min-w-0">
            <AccountCombobox
              value={line.account_number}
              accounts={accounts}
              catalog={catalog}
              notActivatedLabel={notActivatedLabel}
              onChange={(value) => onAccountChange(index, value)}
              onCreateAccount={onCreateAccount ? (prefill) => onCreateAccount(index, prefill) : undefined}
              onCommit={onAccountCommit ? () => onAccountCommit(index) : undefined}
              inputRef={accountInputRef ? (el) => accountInputRef(index, el) : undefined}
              selectedName={accountNameInline ? undefined : accountName?.(line.account_number)}
              inlineName={accountNameInline ? accountName?.(line.account_number) : undefined}
              disabled={accountsDisabled}
            />
            {renderAccountExtra?.(index)}
          </div>
          {withDescription && (
            <div className="col-span-2 min-w-0 space-y-1 sm:col-span-1">
              {renderDescription || !onDescriptionChange ? (
                renderDescription?.(index)
              ) : (
                <Input
                  value={line.line_description ?? ''}
                  onChange={(e) => onDescriptionChange(index, e.target.value)}
                  onKeyDown={onDescriptionKeyDown?.(index)}
                  placeholder={labels.descriptionPlaceholder ?? labels.description}
                  aria-label={labels.description}
                />
              )}
              {renderDescriptionExtra?.(index)}
            </div>
          )}
          <div className="col-span-2 grid grid-cols-2 gap-2 sm:contents">
            {amountInput(index, 'debit_amount', labels.debit)}
            {amountInput(index, 'credit_amount', labels.credit)}
          </div>
          {extraColumn && extraCell(extraColumn, index)}
          <div className="col-start-2 row-start-1 flex items-center justify-end sm:col-start-auto sm:row-start-auto">
            {renderRowActions?.(index)}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:text-destructive"
              onClick={() => onRemove(index)}
              disabled={lines.length <= minLines}
              aria-label={labels.removeRow}
            >
              <TrashIcon className="h-4 w-4" />
            </Button>
          </div>
          {readOnlyRows(index)}
        </div>
      ))}

      {totals && (
        <div
          data-booking-figure="total"
          className={cn(
            'grid grid-cols-[minmax(0,1fr)_auto_auto] gap-4 px-1 pt-2 text-sm font-semibold tabular-nums sm:gap-2',
            columns,
          )}
        >
          <span className={cn(withDescription && 'sm:col-span-2')}>{totals.label}</span>
          <span className={cn('text-right', totals.amountClassName)}>
            <span className="sm:hidden">{labels.debit} </span>
            <span translate="no">{totals.debit}</span>
          </span>
          <span className={cn('text-right', totals.amountClassName)}>
            <span className="sm:hidden">{labels.credit} </span>
            <span translate="no">{totals.credit}</span>
          </span>
          {trailingCells}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={onAdd} className={cn(!toolbar && 'w-full sm:w-auto')}>
          <PlusIcon className="h-4 w-4" />
          {labels.addRow}
        </Button>
        {toolbar}
      </div>
    </div>
  )
}
