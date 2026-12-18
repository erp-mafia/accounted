'use client'

import type { ReactNode } from 'react'
import { BrandMark } from '@/components/parties/BrandMark'

/**
 * The head of an opened row that is not a document, laid out as Inkommande
 * heads an opened document (FocusStage): who it is, one muted line of what it
 * is, and the amount in the headline numerals, beside the name where the
 * column has the room and under it where it does not, over a hairline.
 */
export function PaneHead({ name, meta, amount, chip }: { name: string; meta: ReactNode; amount?: string | null; chip?: ReactNode }) {
  return (
    <header className="@container">
      <div className="flex items-start gap-3 border-b-hairline pb-6">
        <BrandMark name={name} variant="mark" size={40} />
        <div className="min-w-0 flex-1">
          <h2 data-ph-mask="" className="text-2xl leading-8 tracking-[-0.02em] [overflow-wrap:anywhere] @lg:text-3xl @lg:leading-9">
            {name}
          </h2>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {meta}
            {chip}
          </div>
          {amount && (
            <p data-ph-mask="" className="mt-2 font-display text-2xl leading-8 tracking-[-0.02em] tabular-nums @lg:hidden">
              {amount}
            </p>
          )}
        </div>
        {amount && (
          <p data-ph-mask="" className="hidden shrink-0 pt-1 font-display text-3xl leading-9 tracking-[-0.02em] tabular-nums @lg:block">
            {amount}
          </p>
        )}
      </div>
    </header>
  )
}

/** Facts as plain lines in the page's own pattern ("Det här vet vi"): a muted label, the value in the body ink. */
export function PaneFacts({ rows }: { rows: ReadonlyArray<{ label: string; value: ReactNode } | null | false> }) {
  const shown = rows.filter((row): row is { label: string; value: ReactNode } => Boolean(row))
  if (shown.length === 0) return null
  return (
    <dl className="space-y-1 text-[13px]">
      {shown.map((row) => (
        <div key={row.label}>
          <dt className="inline text-muted-foreground">{row.label}:</dt>{' '}
          <dd data-ph-mask="" className="inline [overflow-wrap:anywhere]">
            {row.value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** The row's answers: the one filled button for the next step first, the quiet ones after it. */
export function PaneActions({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">{children}</div>
      {note}
    </div>
  )
}
