'use client'

import { useEffect, useState } from 'react'
import { SpinnerIcon } from '@/components/icons'
import { Skeleton } from '@/components/ui/skeleton'

export interface Verdict {
  tone: 'ok' | 'warn' | 'info'
  text: string
  href?: string
}

/** The verdict lines: each draws its check (or dot) 260 ms after the previous. */
export function VerdictList({ verdicts, loading, base = 200, narrow, onOpen }: {
  verdicts: Verdict[]
  loading?: boolean
  base?: number
  narrow?: boolean
  /** Follows a verdict's link out of the act: its gate sends a plain link back (lib/onboarding/books-gate.ts). */
  onOpen?: (href: string) => void
}) {
  const cls = `bks-verdicts${narrow ? ' is-narrow' : ''}`
  if (loading) {
    return (
      <div className={cls} role="status" aria-busy="true">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    )
  }
  return (
    <ul className={cls}>
      {verdicts.map((v, i) => (
        <VerdictLine key={v.text} verdict={v} delay={base + i * 260} onOpen={onOpen} />
      ))}
    </ul>
  )
}

export function VerdictLine({ verdict, delay, onOpen }: { verdict: Verdict; delay: number; onOpen?: (href: string) => void }) {
  const [on, setOn] = useState(false)
  useEffect(() => {
    const id = window.setTimeout(() => setOn(true), delay)
    return () => window.clearTimeout(id)
  }, [delay])
  const href = verdict.href
  const body = href ? (
    <a
      href={href}
      className="bks-vlink"
      onClick={onOpen && ((event) => {
        event.preventDefault()
        onOpen(href)
      })}
    >
      {verdict.text}
    </a>
  ) : (
    <span>{verdict.text}</span>
  )
  return (
    <li className={`bks-v is-${verdict.tone}${on ? ' is-on' : ''}`}>
      <span className="bks-vmark" aria-hidden="true">
        {verdict.tone === 'ok' ? (
          <svg viewBox="0 0 24 24" width="16" height="16">
            <path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          <span className="bks-vdot" />
        )}
      </span>
      {body}
    </li>
  )
}

/** Facts that ink in one after the other under a name (the file, the provider, the bank). */
export function Facts({ facts }: { facts: { text: string; warn?: boolean }[] }) {
  return (
    <div className="bks-facts" aria-live="polite">
      {facts.map((f, i) => (
        <span key={f.text} className={`bks-f${f.warn ? ' is-warn' : ''}`} style={{ animationDelay: `${i * 150}ms` }}>
          {i > 0 ? ' · ' : ''}
          {f.text}
        </span>
      ))}
    </div>
  )
}

export function Wait({ text, height }: { text: string; height?: number }) {
  return (
    <div className="bank-wait" role="status" style={height ? { height } : undefined}>
      <SpinnerIcon className="h-4 w-4 animate-spin" aria-hidden="true" />
      <span>{text}</span>
    </div>
  )
}
