'use client'

import * as React from 'react'
import Link from 'next/link'
import { ChevronRightIcon, DocumentTextIcon } from '@/components/icons'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { cn } from '@/lib/utils'

/** Where one thing on Lämna in stands: done, the one being waited on now, or not begun. */
export type HubGlyphState = 'done' | 'now' | 'empty'

/** The 16px mark beside a row or a timeline point: a green check, a ring around a dot, or an empty ring. */
export function HubGlyph({ state }: { state: HubGlyphState }) {
  if (state === 'done') return <StatusGlyph tone="ok" size={16} />
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden="true" className="shrink-0">
      {state === 'now' ? (
        <>
          <circle cx="8" cy="8" r="6" fill="none" className="stroke-foreground" strokeWidth="1.2" />
          <circle cx="8" cy="8" r="2.6" className="fill-foreground" />
        </>
      ) : (
        <circle cx="8" cy="8" r="6" fill="none" className="stroke-foreground/30" strokeWidth="1" />
      )}
    </svg>
  )
}

/** The status beside a row's title: green once done, quiet before, amber when something needs the person. */
export function HubBadge({ tone, children }: { tone: 'done' | 'open' | 'attention'; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        'inline-flex h-[22px] items-center whitespace-nowrap rounded-md px-[7px] text-xs font-medium',
        tone === 'done' && 'bg-success/9 text-success',
        tone === 'open' && 'bg-secondary/80 text-foreground/80',
        tone === 'attention' && 'bg-warning/12 text-attn',
      )}
    >
      {children}
    </span>
  )
}

/**
 * One of the things that finish the year, as a row that opens: its mark, its
 * name and deadline, its status, and below it what to do. One row is open at
 * a time; the step decides which.
 */
export function HubRow({
  id,
  open,
  onToggle,
  glyph,
  title,
  sub,
  badge,
  children,
}: {
  id: string
  open: boolean
  onToggle: () => void
  /** null draws no mark: where the thing stands is not known, and an empty ring says it is not begun. */
  glyph: HubGlyphState | null
  title: React.ReactNode
  sub?: React.ReactNode
  badge: React.ReactNode
  children: React.ReactNode
}) {
  const bodyId = `${id}-body`
  return (
    <div className="border-b-hairline">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={bodyId}
        className="grid w-full grid-cols-[16px_minmax(0,1fr)_auto_14px] items-center gap-3 rounded-lg px-1 py-3.5 text-left transition-colors duration-150 hover:bg-secondary/35"
      >
        {glyph ? <HubGlyph state={glyph} /> : <span />}
        <span className="min-w-0">
          <span className="block text-[13px] font-medium text-strong">{title}</span>
          {sub ? <span className="mt-px block text-xs leading-4 text-muted-foreground">{sub}</span> : null}
        </span>
        {/* An empty cell keeps the chevron in its column on a row without a status. */}
        {badge ?? <span />}
        <ChevronRightIcon
          className={cn('h-3.5 w-3.5 text-muted-foreground transition-transform duration-150', open && 'rotate-90')}
          aria-hidden="true"
        />
      </button>
      {open ? (
        <div id={bodyId} className="animate-rise space-y-4 pb-6 pl-1 pr-1 pt-1 sm:pl-8">
          {children}
        </div>
      ) : null}
    </div>
  )
}

export interface TimelinePoint {
  key: string
  title: React.ReactNode
  /** Under the title: when it happened, or what happens while it is the one waited on. */
  detail?: React.ReactNode
  /** Shown only on the point waited on now: what the person can do there. */
  actions?: React.ReactNode
}

/**
 * Points in order with a line between them: the first `reached` are done
 * (green), the next is the one waited on now, the rest are still to come.
 */
export function Timeline({ points, reached }: { points: readonly TimelinePoint[]; reached: number }) {
  return (
    <ol className="list-none p-0">
      {points.map((point, i) => {
        const state: HubGlyphState = i < reached ? 'done' : i === reached ? 'now' : 'empty'
        const last = i === points.length - 1
        return (
          <li key={point.key} className="relative grid grid-cols-[16px_minmax(0,1fr)] gap-3 pb-4 last:pb-0">
            {!last ? (
              <span
                aria-hidden="true"
                className={cn('absolute bottom-0.5 left-[7.5px] top-[19px] w-px', state === 'done' ? 'bg-success/35' : 'bg-border')}
              />
            ) : null}
            <span className="mt-0.5">
              <HubGlyph state={state} />
            </span>
            <div className="min-w-0">
              <div
                className={cn(
                  'text-[13px]',
                  state === 'empty' ? 'text-foreground/70' : 'text-strong',
                  state === 'now' && 'font-medium',
                )}
              >
                {point.title}
              </div>
              {point.detail && state !== 'empty' ? (
                <div className="mt-px text-xs leading-[18px] text-muted-foreground">{point.detail}</div>
              ) : null}
              {point.actions && state === 'now' ? <div className="mt-2 flex flex-wrap gap-2">{point.actions}</div> : null}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

export interface DoneFile {
  key: string
  label: React.ReactNode
  sub: React.ReactNode
  href: string
  /** A file served by the API opens in a new tab; a page in the app opens here. */
  external?: boolean
}

/** The year is done: one sentence, then what belongs to it, each a tile to open. */
export function DoneCard({ title, body, files }: { title: React.ReactNode; body: React.ReactNode; files: readonly DoneFile[] }) {
  return (
    <section className="animate-rise rounded-xl bg-control px-5 pb-5 pt-5 shadow-raised sm:px-6">
      <h3 className="flex items-center gap-2.5 text-xl font-medium leading-7 text-strong">
        <StatusGlyph tone="ok" size={16} />
        {title}
      </h3>
      <p className="mt-1 text-[13px] text-muted-foreground">{body}</p>
      {files.length > 0 ? (
        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          {files.map((file) => (
            <Link
              key={file.key}
              href={file.href}
              {...(file.external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
              className="flex items-center gap-2.5 rounded-lg bg-control px-3 py-2.5 text-[13px] text-strong shadow-raised transition-shadow duration-150 hover:shadow-raised-hover"
            >
              <DocumentTextIcon className="h-[18px] w-[18px] shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0">
                <span className="block truncate">{file.label}</span>
                <span className="block truncate text-xs text-muted-foreground">{file.sub}</span>
              </span>
            </Link>
          ))}
        </div>
      ) : null}
    </section>
  )
}
