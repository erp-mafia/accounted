'use client'

import type { ReactNode } from 'react'
import type { Icon } from '@/components/icons'
import { useBranding } from '@/lib/branding/brand-context'
import { DEFAULT_LOGO_PATH } from '@/lib/branding/service'
import { cn } from '@/lib/utils'
import styles from './ConnectPicture.module.css'

/** How a service's mark is drawn at its end of the picture. */
export type ConnectMark =
  /** A one-colour SVG path (the vendor marks) on the white plate. */
  | { kind: 'path'; path: string; fill: string }
  /** A logo file from public/logos on the white plate. */
  | { kind: 'image'; src: string }
  /** An app icon whose own colour fills the square (Kivra, Billo, WhatsApp's mark): the icon is the plate. */
  | { kind: 'tile'; src: string }
  | { kind: 'tile'; node: ReactNode }
  /** A mark the app draws itself (WhatsApp's) on the white plate. */
  | { kind: 'node'; node: ReactNode }
  /** No mark of its own: the icon its row wears, on the white plate. */
  | { kind: 'icon'; icon: Icon }

/** What the connection moves, drawn small on the arc. */
export type ConnectTraveler = 'receipt' | 'invoice' | 'letter' | 'order' | 'payment' | 'document' | 'card'

export interface ConnectPictureProps {
  /** The outside service: its mark and its name under it. */
  service: { mark: ConnectMark; name: string }
  /** The place in the app the connection fills, or sends from: its name under the app's mark. */
  place: string
  traveler: ConnectTraveler
  /**
   * 'in' (default): the service on the left, and what it holds travels into
   * the app. 'out': the app on the left, and what it sends travels to the
   * service. The trip always reads left to right.
   */
  direction?: 'in' | 'out'
}

/**
 * The service's mark, the app's mark, and the thing the connection moves
 * travelling from one to the other (ConnectPicture.module.css). Decorative:
 * the lines under it say the same in words.
 */
export function ConnectPicture({ service, place, traveler, direction = 'in' }: ConnectPictureProps) {
  const serviceEnd = <ServiceEnd mark={service.mark} name={service.name} landing={direction === 'out'} />
  const appEnd = <AppEnd place={place} landing={direction === 'in'} />
  return (
    <div aria-hidden="true" className={styles.stage}>
      {direction === 'in' ? serviceEnd : appEnd}
      <div className={styles.track}>
        <svg className={styles.arc} viewBox="0 0 128 48" width="128" height="48" focusable="false">
          <path d="M -8 30 Q 64 -6 136 30" />
        </svg>
        <span className={styles.traveler}>
          <Traveler kind={traveler} />
        </span>
      </div>
      {direction === 'in' ? appEnd : serviceEnd}
    </div>
  )
}

function ServiceEnd({ mark, name, landing }: { mark: ConnectMark; name: string; landing: boolean }) {
  return (
    <div className={styles.end}>
      <span className={cn(styles.slot, landing && styles.landing)}>
        {mark.kind === 'tile' ? (
          <span className={styles.tile}>
            {'src' in mark ? (
              // eslint-disable-next-line @next/next/no-img-element -- a small app icon from public/logos, already sized
              <img src={mark.src} alt="" width={40} height={40} />
            ) : (
              mark.node
            )}
          </span>
        ) : (
          <span className={styles.plate}>
            {mark.kind === 'path' ? (
              <svg viewBox="0 0 24 24" focusable="false">
                <path d={mark.path} fill={mark.fill} />
              </svg>
            ) : mark.kind === 'image' ? (
              // eslint-disable-next-line @next/next/no-img-element -- a logo file from public/logos, nothing for the optimizer to do
              <img src={mark.src} alt="" width={32} height={32} />
            ) : mark.kind === 'icon' ? (
              <mark.icon aria-hidden="true" className={styles.glyph} />
            ) : (
              mark.node
            )}
          </span>
        )}
      </span>
      <span className={styles.name}>{name}</span>
    </div>
  )
}

/** The app's own mark (a byrå's logo on its host), and the place in the app under it. */
function AppEnd({ place, landing }: { place: string; landing: boolean }) {
  const { logoUrl, logoPath } = useBranding()
  return (
    <div className={styles.end}>
      <span className={cn(styles.slot, landing && styles.landing)}>
        {logoUrl ? (
          // A byrå's own logo, usually a wordmark: on the white plate, contained.
          <span className={styles.plate}>
            {/* eslint-disable-next-line @next/next/no-img-element -- the brand's uploaded logo, already sized; the optimizer's host list is fixed at build time */}
            <img src={logoUrl} alt="" width={32} height={32} />
          </span>
        ) : (
          // The app's own icon is a tile of its own, drawn with its corners and margin.
          // eslint-disable-next-line @next/next/no-img-element -- a small file from public/, nothing for the optimizer to do
          <img src={logoPath} alt="" width={48} height={48} className={cn('h-12 w-12', logoPath === DEFAULT_LOGO_PATH && 'dark:invert')} />
        )}
      </span>
      <span className={styles.name}>{place}</span>
    </div>
  )
}

const PAPER = '#fff'
const EDGE = 'rgb(28 24 18 / 0.32)'
const TEXT = 'rgb(28 24 18 / 0.28)'
const FIGURE = 'rgb(28 24 18 / 0.55)'

/** The thing on the arc: paper drawn in the ink, a few lines of text and the figure that matters. */
function Traveler({ kind }: { kind: ConnectTraveler }) {
  switch (kind) {
    case 'receipt':
      // A paper receipt: a few lines of text and a torn edge.
      return (
        <svg viewBox="0 0 18 22" width="18" height="22" focusable="false">
          <path d="M1.5 1.5h15v18l-2.5-1.5-2.5 1.5-2.5-1.5-2.5 1.5-2.5-1.5-2.5 1.5z" fill={PAPER} stroke={EDGE} strokeWidth="1" strokeLinejoin="round" />
          <path d="M4.5 6h6M4.5 9h9M4.5 12h7" stroke={TEXT} strokeWidth="1.2" strokeLinecap="round" />
          <path d="M10 15.2h3.5" stroke={FIGURE} strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      )
    case 'invoice':
      // A page with a folded corner, its rows, and the sum at the foot.
      return (
        <svg viewBox="0 0 18 22" width="18" height="22" focusable="false">
          <path d="M1.5 1.5h10.5l4.5 4.5v14.5h-15z" fill={PAPER} stroke={EDGE} strokeWidth="1" strokeLinejoin="round" />
          <path d="M12 1.5v4.5h4.5" fill="none" stroke={EDGE} strokeWidth="1" strokeLinejoin="round" />
          <path d="M4.5 6h4.5M4.5 10h9M4.5 13h9" stroke={TEXT} strokeWidth="1.2" strokeLinecap="round" />
          <path d="M9.5 17h4" stroke={FIGURE} strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      )
    case 'letter':
      // An envelope.
      return (
        <svg viewBox="0 0 22 16" width="22" height="16" focusable="false">
          <rect x="1" y="1" width="20" height="14" rx="2" fill={PAPER} stroke={EDGE} strokeWidth="1" />
          <path d="M2 2.4 11 9l9-6.6" fill="none" stroke={FIGURE} strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    case 'order':
      // A shopping bag.
      return (
        <svg viewBox="0 0 18 22" width="18" height="22" focusable="false">
          <path d="M2.5 7.5h13l-1 13h-11z" fill={PAPER} stroke={EDGE} strokeWidth="1" strokeLinejoin="round" />
          <path d="M6 9.5V5.5a3 3 0 0 1 6 0v4" fill="none" stroke={FIGURE} strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      )
    case 'payment':
      // One row of a statement: a mark, a name and the amount.
      return (
        <svg viewBox="0 0 28 14" width="28" height="14" focusable="false">
          <rect x="0.5" y="0.5" width="27" height="13" rx="3.5" fill={PAPER} stroke={EDGE} strokeWidth="1" />
          <circle cx="6" cy="7" r="2.2" fill={TEXT} />
          <path d="M10.5 7h6" stroke={TEXT} strokeWidth="1.2" strokeLinecap="round" />
          <path d="M19.5 7h4.5" stroke={FIGURE} strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      )
    case 'document':
      // A form: a heading and the boxes it is filled in with.
      return (
        <svg viewBox="0 0 18 22" width="18" height="22" focusable="false">
          <rect x="1.5" y="1.5" width="15" height="19" rx="1.5" fill={PAPER} stroke={EDGE} strokeWidth="1" />
          <path d="M4.5 5.5h6" stroke={FIGURE} strokeWidth="1.2" strokeLinecap="round" />
          <path d="M4.5 9.5h4M4.5 13.5h4M4.5 17h4" stroke={TEXT} strokeWidth="1.2" strokeLinecap="round" />
          <path d="M10.5 8.5h3v2h-3zM10.5 12.5h3v2h-3z" fill="none" stroke={TEXT} strokeWidth="1" strokeLinejoin="round" />
        </svg>
      )
    case 'card':
      // A payment card.
      return (
        <svg viewBox="0 0 24 16" width="24" height="16" focusable="false">
          <rect x="0.5" y="0.5" width="23" height="15" rx="2.5" fill={PAPER} stroke={EDGE} strokeWidth="1" />
          <path d="M0.5 5h23" stroke={TEXT} strokeWidth="2" />
          <path d="M4 11h5" stroke={TEXT} strokeWidth="1.2" strokeLinecap="round" />
          <path d="M15.5 11h4" stroke={FIGURE} strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      )
  }
}
