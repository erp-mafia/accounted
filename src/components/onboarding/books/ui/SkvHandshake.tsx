'use client'

import { useId } from 'react'
import type { SkvPhase } from '@/lib/onboarding-books/reducer'

/** Kivra's app icon (public/logos), the one the Inkorg's rows show. */
const KIVRA_ICON = '/logos/kivra.png'

/** Skatteverket's mark in one ink (public/logos), drawn light on a dark chip. */
const SKATTEVERKET_MARK = '/logos/skatteverket.svg'

/**
 * Stämpeln: the Skatteverket mark on its chip, alone, with air around it.
 * While the user is at Skatteverket a faint dashed ring turns slowly outside
 * the chip. On return the chip's own border turns sage as one stroke travels
 * around it, then a small check badge appears at its lower right. Nothing
 * else moves. Every phase is a class on the svg.
 *
 * `mark="kivra"` draws Kivra's app icon, the same file the Inkorg's rows
 * show (components/inkorg/door-icon.tsx), cut round: the Underlagen step's
 * stamp while the person activates Accounted at Kivra.
 */
export function SkvHandshake({
  phase,
  holdText,
  mark = 'skatteverket',
}: {
  phase: SkvPhase
  holdText: string
  leftLabel?: string
  rightLabel?: string
  mark?: 'skatteverket' | 'kivra'
}) {
  const cls = phase === 'away' ? 'is-away' : phase === 'back' ? 'is-back' : phase === 'done' ? 'is-back is-done' : ''
  const clipId = `stamp-clip-${useId().replace(/:/g, '')}`
  return (
    <div className="skv-stage">
      <svg className={`stamp ${cls}`} viewBox="0 0 240 200" width="240" height="200" aria-hidden="true">
        <circle className="wait" cx="120" cy="88" r="56" />
        <circle className="chip" cx="120" cy="88" r="44" />
        <g className="mark">
          {mark === 'kivra' ? (
            <>
              <clipPath id={clipId}>
                <circle cx="120" cy="88" r="26" />
              </clipPath>
              <image href={KIVRA_ICON} x="94" y="62" width="52" height="52" clipPath={`url(#${clipId})`} preserveAspectRatio="xMidYMid slice" />
            </>
          ) : (
            <image className="dark:invert" href={SKATTEVERKET_MARK} x="94" y="62" width="52" height="52" />
          )}
        </g>
        <circle className="ring" cx="120" cy="88" r="44" pathLength="1" transform="rotate(-90 120 88)" />
        <g transform="translate(152 120)">
          <g className="badge">
            <circle r="13" />
            <path d="M-5 0.5 L-1.5 4 L5.5 -4" pathLength="1" />
          </g>
        </g>
        {holdText ? <text className="hold" x="120" y="180">{holdText}</text> : null}
      </svg>
    </div>
  )
}
