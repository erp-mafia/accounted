'use client'

import * as React from 'react'
import { useTranslations } from 'next-intl'
import { Input } from '@/components/ui/input'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { fieldCommit, fieldTextAfterSave } from '@/lib/bokslut/arsredovisning/flow/saved-value'
import { parseAmountInput } from '@/lib/money'
import { cn, formatRowAmount } from '@/lib/utils'

/**
 * A field the person types into, saved when they leave it: the text is kept
 * as typed while they edit, and leaving the field (or Enter on one line)
 * saves it when it reads as a new value. The text stays until its save is
 * stored; a refused save leaves it in the field as typed, `failed` until it
 * changes, and leaving the field tries again. Text that reads as nothing
 * valid stays in the field, marked, and is not saved; Escape puts the stored
 * value back. While untouched the field shows the stored value.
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
  /** Save the value; answers whether it was stored. */
  onCommit: (value: T | null) => Promise<boolean>
}) {
  const [text, setText] = React.useState<string | null>(null)
  // The text whose save was refused: marked until the field holds something else.
  const [refused, setRefused] = React.useState<string | null>(null)
  // The save on its way and the value it carries (fieldCommit).
  const sending = React.useRef<{ value: T | null; stored: Promise<boolean> } | null>(null)
  // The last save sent from the field: only its answer lets the text go or marks it refused.
  const last = React.useRef<object | null>(null)
  const current = text === null ? value : parse(text)
  const invalid = current === undefined

  /** Save what is typed now; answers whether it is stored (true when there was nothing to save). */
  const commit = (): Promise<boolean> => {
    if (text === null) return Promise.resolve(true)
    if (current === undefined) return Promise.resolve(false)
    const typed = text
    const answered = (save: object) => (stored: boolean) => {
      // A save sent after this one holds the text now: what is typed may match this one again.
      if (last.current !== save) return stored
      setText((now) => fieldTextAfterSave(now, typed, stored))
      if (!stored) setRefused(typed)
      return stored
    }
    const running = sending.current
    const next = fieldCommit(current, value, running, refused !== null && parse(refused) === current)
    if (next === 'join' && running) return running.stored.then(answered(running))
    if (next === 'unchanged') {
      setText(null)
      return Promise.resolve(true)
    }
    setRefused(null)
    const save = {
      value: current,
      stored: onCommit(current).catch(() => false), // Safe to ignore: a save that threw was not stored, and reads as refused
    }
    sending.current = save
    last.current = save
    void save.stored.then(() => {
      if (sending.current === save) sending.current = null
    })
    return save.stored.then(answered(save))
  }

  const discard = () => {
    setText(null)
    setRefused(null)
  }

  return {
    /** What the field reads as now: the stored value while untouched, undefined while the text is not valid. */
    current,
    invalid,
    /** The person typed a value not stored yet: being typed, on its way, or refused. */
    editing: text !== null,
    /** The save of what the field holds was refused: it stays as typed, not saved. */
    failed: text !== null && text === refused,
    /** Save what is typed now, as leaving the field does: for a button that closes the field. */
    commit,
    /** Drop what is typed and show the stored value again, as Escape does. */
    discard,
    field: {
      value: text ?? (value === null ? '' : format(value)),
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setText(event.target.value),
      onBlur: () => void commit(),
      onKeyDown: (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        if (event.key === 'Escape') discard()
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
 * save is out, that a field holds text whose save was refused (`failed`),
 * otherwise that it saves by itself, so no Spara button is missed.
 */
export function FlowSaveNote({ saving, failed, label }: { saving: boolean; failed?: boolean; label: string }) {
  const t = useTranslations('annualReportFlow.footer')
  const tCommon = useTranslations('common')
  if (saving) return <span>{tCommon('saving')}</span>
  if (failed) return <span>{t('not_saved')}</span>
  return (
    <span className="inline-flex items-center gap-1.5">
      <StatusGlyph tone="ok" />
      {label}
    </span>
  )
}
