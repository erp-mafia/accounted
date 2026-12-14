'use client'

import { useState, type ComponentProps } from 'react'
import { useLocale } from 'next-intl'
import { rowNumberText, rowNumberValue } from '@/lib/invoices/editor/row-number'

/**
 * An invoice row's Antal or À-pris (lib/invoices/editor/row-number.ts). A
 * text field, not a number field, so a comma and a dot both mean decimals
 * whatever language the browser is in; the form value is the number a
 * number field handed over, or NaN where it handed NaN. What the person
 * types stays as typed while they type; once the field is left, and for a
 * value set from outside (an article, a copy, a price including VAT), it
 * shows the row's number with the language's decimal mark. Text that is not
 * a number stays, marked invalid, and counts as no number.
 */
export function RowNumberInput({
  value,
  onValueChange,
  onBlur,
  'aria-invalid': ariaInvalid,
  ...props
}: Omit<ComponentProps<'input'>, 'type' | 'value' | 'defaultValue' | 'onChange'> & {
  value: number | null | undefined
  onValueChange: (value: number) => void
}) {
  const decimal = useLocale().startsWith('sv') ? ',' : '.'
  const [typed, setTyped] = useState<{ text: string; value: number } | null>(null)
  // Object.is: text that is no number keeps showing while the value is NaN.
  const current = typed && Object.is(typed.value, value) ? typed : null
  const refused = current !== null && Number.isNaN(current.value) && current.text.trim() !== ''
  return (
    <input
      {...props}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      aria-invalid={ariaInvalid || refused || undefined}
      value={current ? current.text : rowNumberText(value, decimal)}
      onChange={(e) => {
        const next = rowNumberValue(e.target.value, decimal)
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
