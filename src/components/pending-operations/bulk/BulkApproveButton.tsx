'use client'

import { Button } from '@/components/ui/button'
import type { BulkApproval } from './use-bulk-approval'

/**
 * A button label that keeps the width of a longer one it changes to, so the
 * button does not move under the pointer between its two presses.
 */
export function ReservedLabel({ shown, reserve }: { shown: string; reserve: string }) {
  return (
    <span className="grid justify-items-center">
      <span className="col-start-1 row-start-1">{shown}</span>
      <span aria-hidden className="invisible col-start-1 row-start-1">
        {reserve}
      </span>
    </span>
  )
}


/**
 * The top bar's approve-all: everything that can be approved together. Its
 * first press arms it with what it does under it (BulkApproveAllPanel), its
 * second press or Enter approves.
 */
export function BulkApproveAllButton({
  bulk,
  idle,
  onPress,
  canWrite,
  rejecting,
  reading = false,
  title,
}: {
  bulk: BulkApproval
  /** Its words before the first press. */
  idle: string
  onPress: () => void
  canWrite: boolean
  /** A rejection is running on the page: the approval waits for it. */
  rejecting: boolean
  /** The rest of the queue is being read before it can approve all of it. */
  reading?: boolean
  /** Why it is locked, for a reader. */
  title?: string
}) {
  // Read off the hook before the button takes its ref: what the button shows is plain values.
  const { topRef, committing, runFrom, armedFrom } = bulk
  const label = bulk.labelOf('top', idle, bulk.eligible.length)
  return (
    <Button
      ref={topRef}
      size="toolbar"
      disabled={!canWrite || committing || rejecting || reading}
      loading={reading || (committing && runFrom === 'top')}
      title={title}
      aria-expanded={armedFrom === 'top'}
      aria-keyshortcuts={armedFrom === 'top' ? 'Enter' : undefined}
      onClick={onPress}
    >
      {/* Its words: its progress while it runs, the second press's while armed. */}
      <ReservedLabel shown={label.shown} reserve={label.reserve} />
    </Button>
  )
}
