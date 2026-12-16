import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import styles from './skills.module.css'

/**
 * A folder on its own with its name under it, as a button or a link: the
 * hover wash, and the folder inside opens a little on hover or focus.
 */
export const FOLDER_TILE_CLASS = cn(
  styles.folderTile,
  'flex h-full w-full flex-col items-center gap-2.5 rounded-lg px-2 pb-3 pt-4 text-center outline-none transition-colors duration-150 hover:bg-secondary/60 focus-visible:ring-2 focus-visible:ring-ring/70',
)

/**
 * The picture of an agent instruction, and of a folder in Arkiv: a folder in
 * the item's colour with up to three `papers` inside and, where it has one,
 * its `mark` on the front flap. Closed it rests with the papers tucked in;
 * hovering its card or tile (or `open`) lifts the front flap and fans the
 * papers out. `opening` plays that once as an open folder appears. On the
 * item's page it stands open and the papers drift a little. Plain CSS, drawn
 * for Accounted (the look follows the operator's folder reference; no code is
 * taken from it).
 */
export function Folder({
  hue,
  size = 64,
  open = false,
  opening = false,
  drift = false,
  papers = 3,
  mark,
}: {
  hue: number
  size?: number
  open?: boolean
  opening?: boolean
  drift?: boolean
  papers?: 1 | 2 | 3
  mark?: ReactNode
}) {
  return (
    <span
      className={styles.folder}
      data-open={open ? '' : undefined}
      data-opening={opening ? '' : undefined}
      data-drift={drift ? '' : undefined}
      style={{ ['--fh' as string]: hue, width: size, height: Math.round(size * 0.8) }}
      aria-hidden
    >
      <span className={styles.folderBack} />
      {papers > 1 && <span className={`${styles.folderPaper} ${styles.fp1}`} />}
      {papers !== 2 && <span className={`${styles.folderPaper} ${styles.fp2}`} />}
      {papers > 1 && <span className={`${styles.folderPaper} ${styles.fp3}`} />}
      <span className={styles.folderFront}>{mark}</span>
    </span>
  )
}
