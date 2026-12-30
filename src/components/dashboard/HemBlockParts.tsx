import type { ReactNode } from 'react'
import Link from 'next/link'
import { CheckIcon } from '@/components/icons'
import { Skeleton } from '@/components/ui/skeleton'
import { StatusGlyph } from '@/components/ui/status-glyph'
import type { HemBlockId } from '@/lib/hem/blocks'
import { bankCurvePaths, type BankCurve, type ResultBars } from '@/lib/hem/charts'
import type { MonthPreparer } from '@/lib/hem/month'
import { cn, formatWholeKr } from '@/lib/utils'

/**
 * What Hem's blocks are drawn with (app/(dashboard)/hem-blocks.tsx reads what
 * they show). No state and no measuring: the charts are placed in shares of
 * their own width, so they are drawn on the server and fit a phone. The parts
 * answer to the width of the block list, which is their container.
 */

/** Two columns where the block list is wide enough: the figure, then its chart. */
export const BLOCK_SPLIT_CLASS = 'grid grid-cols-1 gap-x-11 gap-y-4 @2xl:grid-cols-[minmax(0,260px)_minmax(0,1fr)]'

/** The logo beside a title; the white ground keeps a dark mark readable in dark mode. */
function BlockLogo({ src }: { src: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" width={18} height={18} className="h-[18px] w-[18px] shrink-0 rounded-sm bg-white object-contain p-px" />
}

export function BlockTitle({ children, href, logos = [] }: { children: ReactNode; href: string; logos?: string[] }) {
  return (
    <h3 className="flex min-h-[18px] items-center gap-2 text-xs font-medium text-muted-foreground">
      {logos.map((src) => <BlockLogo key={src} src={src} />)}
      <Link href={href} className="rounded-sm transition-colors duration-150 hover:text-strong hover:underline hover:underline-offset-[3px] pointer-coarse:py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70">
        {children}
      </Link>
    </h3>
  )
}

export function BlockFigure({ amount, unit = 'kr' }: { amount: number; unit?: string }) {
  return (
    <p data-ph-mask="" className="mt-1.5 whitespace-nowrap font-display text-3xl tabular-nums tracking-[-0.02em] text-strong">
      {formatWholeKr(amount)}
      <span className="ml-1.5 font-sans text-[13px] tracking-normal text-muted-foreground">{unit}</span>
    </p>
  )
}

/** The figure is the same in the books and at the bank or Skatteverket. */
export function BlockAgrees({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5 text-[13px] text-success">
      <CheckIcon className="h-3.5 w-3.5" aria-hidden />
      {children}
    </div>
  )
}

/** What an empty block asks for, where its figure will stand. */
export function BlockAsk({ children }: { children: ReactNode }) {
  return <p className="mt-2 text-balance text-[15px] leading-[22px] text-strong">{children}</p>
}

/** A quiet line under the figure, or in its place when there is nothing to show. */
export function BlockNote({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('mt-1.5 text-[13px] text-muted-foreground', className)}>{children}</div>
}

/** The overdue part of what is owed: the bar and its words. */
export function OverdueShare({ total, overdue, label }: { total: number; overdue: number; label: string }) {
  const share = total > 0 ? Math.min(1, overdue / total) : 0
  return (
    <>
      <div className="mt-3 flex h-1.5 gap-0.5 overflow-hidden rounded-full" aria-hidden>
        <div className="bg-warning" style={{ width: `${share * 100}%` }} />
        <div className="flex-1 bg-foreground/15" />
      </div>
      <div className="mt-2 flex items-center gap-1.5 text-[13px] text-foreground" data-ph-mask="">
        <StatusGlyph tone="warning" />
        {label}
      </div>
    </>
  )
}

const share = (value: number) => `${(value * 100).toFixed(2)}%`

/** The agents' part is the darkest: it is what the bar is read for. */
const PREPARER_CLASS: Record<MonthPreparer, string> = {
  agent: 'bg-strong',
  person: 'bg-foreground/30',
  automatic: 'bg-foreground/15',
  imported: 'bg-foreground/5 outline-1 -outline-offset-1 outline-foreground/30',
}

/** Who prepared a verifikat, as the bar beside the list shows it; the words are for a pointer and a screen reader. */
export function PreparerDot({ by, label }: { by: MonthPreparer; label?: string }) {
  return (
    <span title={label} className="flex shrink-0">
      <span className={cn('h-2 w-2 rounded-full', PREPARER_CLASS[by])} aria-hidden />
      {label && <span className="sr-only">{label}</span>}
    </span>
  )
}

/** Who prepared the month's verifikat: one bar in shares, and each part in words. */
export function PreparedShares({ parts }: { parts: Array<{ by: MonthPreparer; count: number; label: string }> }) {
  const total = parts.reduce((sum, part) => sum + part.count, 0)
  return (
    <>
      <div className="mt-3 flex h-1.5 gap-0.5 overflow-hidden rounded-full" aria-hidden>
        {parts.map((part) => <div key={part.by} className={PREPARER_CLASS[part.by]} style={{ width: share(part.count / total) }} />)}
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-foreground">
        {parts.map((part) => (
          <li key={part.by} className="flex items-center gap-1.5">
            <PreparerDot by={part.by} />
            {part.label}
          </li>
        ))}
      </ul>
    </>
  )
}
/** A date nearer the left edge than this would stand on "I dag". */
const DATE_FROM = 0.14
/** A strip starts no later than this, so a payment on the last day has one too. */
const STRIP_FROM = 0.97

/**
 * The course of the bank balance: a line that steps down where a known payment
 * leaves. The largest payments are named; every day answers a resting pointer,
 * and the same figures are a table for a screen reader.
 */
export function BankCurveChart({ curve, labels }: {
  curve: BankCurve
  labels: {
    title: string
    today: string
    through: string
    /** The balance after the last payment, as it stands at the end of the line. */
    left: string
    belowZero: boolean
    /** Per day of `curve.days`: the date, what is paid, and the whole sentence a pointer reads. */
    days: Array<{ date: string; name: string; sentence: string }>
  }
}) {
  const paths = bankCurvePaths(curve)
  const last = curve.days.length > 0 ? curve.days[curve.days.length - 1].y : curve.startY
  return (
    <figure className="relative h-[136px] text-xs text-muted-foreground" data-ph-mask="">
      <div className="absolute inset-x-0 bottom-6 top-6" aria-hidden>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible">
          <path d={paths.area} className="fill-foreground/6" />
          {curve.zeroY !== null && (
            <path d={`M0 ${100 - curve.zeroY * 100}H100`} className="stroke-foreground/25" strokeWidth={1} strokeDasharray="3 3" fill="none" vectorEffect="non-scaling-stroke" />
          )}
          <path d={paths.line} className="stroke-strong" strokeWidth={1.5} strokeLinejoin="round" fill="none" vectorEffect="non-scaling-stroke" />
        </svg>
        {curve.days.map((day, i) => (
          <div key={day.date}>
            {day.name && (
              <>
                <span className="absolute h-1.5 w-1.5 -translate-x-1/2 translate-y-1/2 rounded-full bg-strong" style={{ left: share(day.x), bottom: share(day.y) }} />
                {/* After the step it stands over the lower line, before it under the upper one: nothing else is drawn in either. */}
                <span
                  className={cn('absolute hidden whitespace-nowrap leading-4 @md:block', day.name === 'after' ? 'pb-1 pl-2' : 'pr-2 pt-1')}
                  style={day.name === 'after'
                    ? { left: share(day.x), bottom: share(day.y) }
                    : { right: share(1 - day.x), top: share(1 - (curve.days[i - 1]?.y ?? curve.startY)) }}
                >
                  {labels.days[i].name}
                </span>
              </>
            )}
          </div>
        ))}
        <span className="absolute right-0 flex items-center gap-1.5 whitespace-nowrap pb-1 font-medium leading-4 tabular-nums text-strong" style={{ bottom: share(last) }}>
          {labels.belowZero && <StatusGlyph tone="warning" />}
          {labels.left}
        </span>
        {/* What a resting pointer reads: the day's strip reaches to the next payment. */}
        {curve.days.map((day, i) => (
          <div key={day.date} title={labels.days[i].sentence} className="absolute -bottom-6 -top-6" style={{ left: share(Math.min(day.x, STRIP_FROM)), right: share(1 - (curve.days[i + 1]?.x ?? 1)) }} />
        ))}
      </div>
      <div className="absolute inset-x-0 bottom-0 h-4 leading-4" aria-hidden>
        <span className="absolute left-0">{labels.today}</span>
        {curve.days.map((day, i) => day.name && day.x >= DATE_FROM && (
          <span key={day.date} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: share(day.x) }}>{labels.days[i].date}</span>
        ))}
        <span className="absolute right-0">{labels.through}</span>
      </div>
      <figcaption className="sr-only">
        {labels.title}
        <ul>
          {labels.days.map((day) => <li key={day.sentence}>{day.sentence}</li>)}
        </ul>
      </figcaption>
    </figure>
  )
}

/** The result month by month: gains over the line, losses under it, the running month as an outline. */
export function ResultBarsChart({ chart, title, labels }: {
  chart: ResultBars
  title: string
  /** Per bar: the month under it, and the sentence a pointer reads. */
  labels: Array<{ month: string; sentence: string }>
}) {
  // A year longer than twelve months names every other month where it is narrow.
  const thin = chart.bars.length > 12
  return (
    <figure data-ph-mask="">
      <div className="relative flex h-[112px]" aria-hidden>
        {chart.bars.some((bar) => bar.below) && <div className="absolute inset-x-0 border-t-hairline" style={{ top: share(chart.zero) }} />}
        {chart.bars.map((bar, i) => (
          <div key={i} className="relative h-full min-w-0 flex-1" title={bar.state === 'ahead' ? undefined : labels[i].sentence}>
            {bar.state !== 'ahead' && (
              <div
                className={cn(
                  'absolute left-1/2 min-h-0.5 w-3/5 max-w-[34px] -translate-x-1/2 rounded-sm',
                  bar.state === 'running' ? 'bg-foreground/5 outline-1 -outline-offset-1 outline-dashed outline-foreground/45' : 'bg-foreground/20',
                )}
                style={bar.below ? { top: share(chart.zero), height: share(bar.height) } : { bottom: share(1 - chart.zero), height: share(bar.height) }}
              />
            )}
          </div>
        ))}
      </div>
      <div className="mt-2 flex text-center text-xs text-muted-foreground" aria-hidden>
        {labels.map((label, i) => (
          <span key={i} className="min-w-0 flex-1"><span className={thin && i % 2 === 1 ? 'hidden @3xl:inline' : undefined}>{label.month}</span></span>
        ))}
      </div>
      <figcaption className="sr-only">
        {title}
        <ul>
          {labels.map((label, i) => chart.bars[i].state !== 'ahead' && <li key={i}>{label.sentence}</li>)}
        </ul>
      </figcaption>
    </figure>
  )
}

/** Names, bars and amounts, largest first. */
export function CostBars({ rows }: { rows: Array<{ key: string; name: string; amount: number }> }) {
  const largest = Math.max(1, ...rows.map((row) => row.amount))
  return (
    <ul className="mt-2" data-ph-mask="">
      {rows.map((row) => (
        <li key={row.key} className="grid min-h-9 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 text-[13px] @2xl:grid-cols-[minmax(0,260px)_minmax(0,1fr)_auto]">
          <span className="truncate text-strong">{row.name}</span>
          <span className="hidden @2xl:block" aria-hidden>
            <span className="block h-2 rounded-sm bg-foreground/20" style={{ width: share(Math.max(0, row.amount) / largest) }} />
          </span>
          <span className="text-right tabular-nums">{formatWholeKr(row.amount)}</span>
        </li>
      ))}
    </ul>
  )
}

/** Holds a block's place while it is read, in the shape it will have. */
export function HemBlockSkeleton({ id }: { id: HemBlockId }) {
  const figure = (
    <div className="space-y-3">
      <Skeleton className="h-4 w-24" />
      <Skeleton className="h-8 w-40" />
    </div>
  )
  return (
    <div className="animate-late" aria-busy="true">
      {id === 'bank' || id === 'result' ? (
        <div className={BLOCK_SPLIT_CLASS}>
          {figure}
          <Skeleton className="h-[136px] w-full" />
        </div>
      ) : id === 'month' ? (
        <div className={BLOCK_SPLIT_CLASS}>
          {figure}
          <div className="space-y-4">{[1, 2, 3, 4, 5].map((i) => <Skeleton key={i} className="h-5 w-full" />)}</div>
        </div>
      ) : id === 'deadlines' || id === 'costs' ? (
        <div className="space-y-4">
          <Skeleton className="h-4 w-32" />
          {[1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-5 w-full" />)}
        </div>
      ) : (
        figure
      )}
    </div>
  )
}
