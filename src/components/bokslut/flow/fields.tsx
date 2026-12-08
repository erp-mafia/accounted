'use client'

import * as React from 'react'
import { useTranslations } from 'next-intl'
import { Input } from '@/components/ui/input'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { parseAmountInput } from '@/lib/money'
import { cn, formatRowAmount } from '@/lib/utils'

/**
 * A field the person types into, saved when they leave it: the text is kept
 * as typed while they edit, and leaving the field (or Enter on one line)
 * saves it when it reads as a new value. Text that reads as nothing valid
 * stays in the field, marked, and is not saved; Escape puts the stored value
 * back. While untouched the field shows the stored value.
 */
export function useFieldDraft<T>({
  value,
  parse,
  format,
  onCommit,
}: {
  /** The stored value (or the one in flight), null for none. */
  value: T | null
  /** The typed text as a value: null for an empty field, undefined when it is not a valid value. */
  parse: (text: string) => T | null | undefined
  format: (value: T) => string
  onCommit: (value: T | null) => void
}) {
  const [text, setText] = React.useState<string | null>(null)
  const current = text === null ? value : parse(text)
  const invalid = current === undefined

  const commit = () => {
    if (text === null || current === undefined) return
    if (current !== value) onCommit(current)
    setText(null)
  }

  return {
    /** What the field reads as now: the stored value while untouched, undefined while the text is not valid. */
    current,
    invalid,
    /** The person is typing a value not saved yet. */
    editing: text !== null,
    /** Save what is typed now, as leaving the field does: for a button that closes the field. */
    commit,
    /** Drop what is typed and show the stored value again, as Escape does. */
    discard: () => setText(null),
    field: {
      value: text ?? (value === null ? '' : format(value)),
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setText(event.target.value),
      onBlur: commit,
      onKeyDown: (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        if (event.key === 'Escape') setText(null)
        else if (event.key === 'Enter' && event.currentTarget instanceof HTMLInputElement) event.currentTarget.blur()
      },
      'aria-invalid': invalid || undefined,
    },
  }
}

/** An amount in kronor typed into a field: empty is none, anything unreadable is invalid. */
export function parseAmountField(text: string): number | null | undefined {
  if (text.trim() === '') return null
  return parseAmountInput(text) ?? undefined
}

/** A stored amount as the field shows it: grouped, öre only when there are any. */
export function formatAmountField(amount: number): string {
  return formatRowAmount(amount)
}

/** A field for a figure with its unit inside it on the right: kronor unless told otherwise. */
export const FlowUnitInput = React.forwardRef<
  HTMLInputElement,
  React.ComponentProps<typeof Input> & { unit?: string; wrapperClassName?: string }
>(function FlowUnitInput({ unit = 'kr', className, wrapperClassName, ...props }, ref) {
  return (
    <span className={cn('relative inline-flex items-center', wrapperClassName)}>
      <Input
        ref={ref}
        inputMode="decimal"
        autoComplete="off"
        className={cn('w-[150px] pr-8 text-right tabular-nums', className)}
        {...props}
      />
      <span className="pointer-events-none absolute right-2.5 text-sm text-muted-foreground">{unit}</span>
    </span>
  )
})

/**
 * The footer's note on a step that saves as it goes: "Sparar..." while a
 * save is out, otherwise that it saves by itself, so no Spara button is
 * missed.
 */
export function FlowSaveNote({ saving, label }: { saving: boolean; label: string }) {
  const tCommon = useTranslations('common')
  if (saving) return <span>{tCommon('saving')}</span>
  return (
    <span className="inline-flex items-center gap-1.5">
      <StatusGlyph tone="ok" />
      {label}
    </span>
  )
}
