'use client'

import { AnchoredPanel } from '@/components/ui/anchored-panel'
import { BulkApproveSummary } from './BulkApproveSummary'
import type { BulkApproval } from './use-bulk-approval'

/** What the top bar's approve-all does, under it while it is armed. */
export function BulkApproveAllPanel({ bulk }: { bulk: BulkApproval }) {
  return (
    <AnchoredPanel
      anchorRef={bulk.topRef}
      open={bulk.armedFrom === 'top'}
      side="bottom"
      align="end"
      onDismiss={bulk.closePanel}
      labelledBy={bulk.panelTitleId}
      className="w-[440px]"
    >
      <BulkApproveSummary ops={bulk.eligible} titleId={bulk.panelTitleId} duplicateSkips={bulk.duplicateSkips} />
    </AnchoredPanel>
  )
}
