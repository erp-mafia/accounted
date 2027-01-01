'use client'

import { useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { cn } from '@/lib/utils'
import { BrandMark } from '@/components/parties/BrandMark'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { FocusDocumentPreview, useDocumentMeta } from '@/components/inkorg/FocusDocumentPreview'
import { FOCUS_SHEET_CLASS } from '@/components/inkorg/FocusDesk'
import { SkatteverketMark } from './SkatteverketMark'

/**
 * The head of an opened row that is not a document, as Inkommande heads an
 * opened document (FocusStage): who it is, one muted line of what it is, and
 * the amount in the headline numerals, beside the name where the column has
 * the room and under it where it does not, over a hairline. Skatteverket's
 * own record carries Skatteverket's mark, as its row in the list does.
 */
export function PaneHead({
  name,
  meta,
  amount,
  chip,
  skatteverket = false,
  className,
}: {
  name: string
  meta: ReactNode
  amount?: string | null
  chip?: ReactNode
  skatteverket?: boolean
  className?: string
}) {
  return (
    <header className={cn('flex items-start gap-3 border-b-hairline pb-6', className)}>
      {skatteverket ? <SkatteverketMark size={40} /> : <BrandMark name={name} variant="mark" size={40} />}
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
    </header>
  )
}

/**
 * The one question and what it rests on, then its answers, as Inkommande asks
 * about a document (FocusDecision): the question large, one muted line of
 * evidence, the answers under them.
 */
export function StageQuestion({ id, question, evidence, children }: { id: string; question: string; evidence?: ReactNode; children?: ReactNode }) {
  return (
    <section aria-labelledby={`q-${id}`} className="space-y-6">
      <div className="space-y-3">
        <h3 id={`q-${id}`} className="text-2xl leading-8 tracking-[-0.02em]">
          {question}
        </h3>
        {evidence}
      </div>
      {children}
    </section>
  )
}

/** The evidence line under a question: 13px in the muted ink. */
export function StageEvidence({ children }: { children: ReactNode }) {
  return (
    <p data-ph-mask="" className="text-[13px] text-muted-foreground">
      {children}
    </p>
  )
}

/** The answers: side by side from a tablet up, full width on a phone, as Inkommande lays them out. */
export function StageActions({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">{children}</div>
}

/** An answer's width: full on a phone, its own from a tablet up. */
export const STAGE_ACTION_WIDTH = 'w-full sm:w-auto'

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

/**
 * A stored document in the sheet's place, as Inkommande shows one: the
 * paper, and "Öppna i full storlek" under it.
 */
export function DocumentSheet({ documentId }: { documentId: string }) {
  const tInkorg = useTranslations('inkorg')
  const [generation, setGeneration] = useState(0)
  const { meta, state } = useDocumentMeta(documentId, generation)
  return (
    <>
      <FocusDocumentPreview meta={meta} state={state} onRetry={() => setGeneration((g) => g + 1)} className={FOCUS_SHEET_CLASS} paper />
      {meta && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          <a href={meta.url} target="_blank" rel="noopener noreferrer" className={QUIET_LINK_CLASS}>
            {tInkorg('open_full_size')}
          </a>
        </div>
      )}
    </>
  )
}

/**
 * What stands in the sheet's place when there is no document: the record
 * itself as one calm object (a bank row, Skatteverket's event, the verifikat
 * a proposal posts): a label over it, its lines, and what is missing.
 */
export function RecordSheet({ label, children, missing }: { label: string; children: ReactNode; missing?: ReactNode }) {
  return (
    <ObjectSheet label={label}>
      <div className="space-y-4">
        <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
        <div className="space-y-1.5 text-[13px]">{children}</div>
        {missing && <p className="border-t-hairline pt-3 text-[13px] text-muted-foreground">{missing}</p>}
      </div>
    </ObjectSheet>
  )
}

/** One line of a record: the label muted on the left, the value on the right. */
export function RecordLine({ label, value, strong = false }: { label: string; value: ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span data-ph-mask="" className={strong ? 'min-w-0 text-right font-medium tabular-nums text-strong' : 'min-w-0 text-right tabular-nums text-foreground'}>
        {value}
      </span>
    </div>
  )
}

/** A single object in the sheet's place, on the raised surface, at the width a sheet has beside the answers. */
export function ObjectSheet({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="w-full rounded-lg bg-control p-5 shadow-raised lg:w-[30rem]">
      {children}
    </section>
  )
}

/**
 * The quiet ways to change course under the answers, as Inkommande's receipt
 * view lays them out (FocusDecision): small underlined text, side by side,
 * at most four. They change the details, pick another match, say it is
 * something else, or open the full editor; the one filled button above
 * them is where the row steers.
 */
export function StageLinks({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap gap-x-4 gap-y-2">{children}</div>
}

/** One quiet way to change course: a button, or a link to the page that has full control. */
export function StageLink({ children, onClick, href, disabled = false }: { children: ReactNode; onClick?: () => void; href?: string; disabled?: boolean }) {
  const className = cn(QUIET_LINK_CLASS, 'text-xs disabled:pointer-events-none disabled:opacity-50')
  if (href) {
    return (
      <Link href={href} className={className}>
        {children}
      </Link>
    )
  }
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={className}>
      {children}
    </button>
  )
}
