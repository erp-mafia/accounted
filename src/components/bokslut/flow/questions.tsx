'use client'

import * as React from 'react'
import { useTranslations } from 'next-intl'
import { cn } from '@/lib/utils'

/** The step an arrow key takes through a radio group: next, previous, or none for any other key. */
function arrowStep(key: string): 1 | -1 | 0 {
  if (key === 'ArrowRight' || key === 'ArrowDown') return 1
  if (key === 'ArrowLeft' || key === 'ArrowUp') return -1
  return 0
}

/**
 * A choice between a few answers, drawn like the toolbar segmented control
 * (the same track, segment height and raised selection) but announced as a
 * radio group: it records an answer, it does not switch a view. Nothing is
 * selected while the question is unanswered.
 *
 * The keyboard follows the WAI-ARIA radio group: the group is one tab stop
 * (the chosen answer, or the first while unanswered), the arrow keys move
 * to the next or previous answer and choose it, wrapping at the ends, and
 * Space chooses the answer in focus.
 */
export function AnswerChoice<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled,
  title,
}: {
  value: T | null
  options: readonly { value: T; label: React.ReactNode }[]
  onChange: (value: T) => void
  /** The question, for assistive technology. */
  label: string
  disabled?: boolean
  /** Why it cannot be answered (a viewer), as its tooltip. */
  title?: string
}) {
  const buttons = React.useRef<(HTMLButtonElement | null)[]>([])
  // The one answer Tab reaches: the chosen one, or the first while unanswered.
  const tabStop = Math.max(0, options.findIndex((option) => option.value === value))

  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = arrowStep(event.key)
    if (step === 0 || disabled) return
    event.preventDefault()
    const next = (index + step + options.length) % options.length
    buttons.current[next]?.focus()
    if (options[next].value !== value) onChange(options[next].value)
  }

  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      title={title}
      className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-lg bg-secondary/80 p-0.5"
    >
      {options.map((option, index) => {
        const selected = value === option.value
        return (
          <button
            key={option.value}
            ref={(node) => {
              buttons.current[index] = node
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={index === tabStop ? 0 : -1}
            disabled={disabled}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={() => {
              if (!selected) onChange(option.value)
            }}
            className={cn(
              'inline-flex h-full items-center rounded-md px-3 text-[13px] font-medium whitespace-nowrap transition-[background-color,box-shadow,color] duration-150',
              selected ? 'bg-control text-strong shadow-raised' : 'text-muted-foreground hover:text-foreground',
              disabled && 'cursor-not-allowed hover:text-muted-foreground',
            )}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

/** Ja or Nej, unanswered until chosen. */
export function YesNo({
  value,
  onChange,
  label,
  disabled,
  title,
}: {
  value: boolean | null
  onChange: (value: boolean) => void
  label: string
  disabled?: boolean
  title?: string
}) {
  const t = useTranslations('annualReportFlow.answer')
  return (
    <AnswerChoice
      value={value === null ? null : value ? 'yes' : 'no'}
      options={[
        { value: 'no', label: t('no') },
        { value: 'yes', label: t('yes') },
      ]}
      onChange={(answer) => onChange(answer === 'yes')}
      label={label}
      disabled={disabled}
      title={title}
    />
  )
}

/**
 * One question of a step: the question and a line of help on the left, the
 * answer on the right, and what the answer opens (a field to fill in) below.
 * `unanswered` marks a question the person tried to approve past.
 */
export function FlowQuestion({
  question,
  help,
  answer,
  unanswered,
  children,
  className,
}: {
  question: React.ReactNode
  help?: React.ReactNode
  /** The control: YesNo, AnswerChoice or a field. */
  answer: React.ReactNode
  unanswered?: boolean
  /** Shown under the question, e.g. the amount a Ja asks for. */
  children?: React.ReactNode
  className?: string
}) {
  const t = useTranslations('annualReportFlow.answer')
  return (
    <div className={cn('border-b-hairline py-3.5', className)}>
      <div className="flex items-start justify-between gap-7">
        <div className="min-w-0 max-w-[470px]">
          <div className="text-[13px] font-medium text-strong">{question}</div>
          {help ? <div className="mt-0.5 text-xs leading-[18px] text-pretty text-muted-foreground">{help}</div> : null}
          {unanswered ? <div className="mt-1 text-xs font-medium text-attn">{t('unanswered')}</div> : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">{answer}</div>
      </div>
      {children ? <div className="mt-3">{children}</div> : null}
    </div>
  )
}
