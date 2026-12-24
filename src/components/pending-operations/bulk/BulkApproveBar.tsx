'use client'

import { useTranslations } from 'next-intl'
import { AnchoredPanel } from '@/components/ui/anchored-panel'
import { Button } from '@/components/ui/button'
import { BulkSelectionBar } from '@/components/ui/bulk-selection-bar'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { RowFailure } from '@/components/ui/row-failure'
import { ReviewRejectChips } from '../ProposalReview'
import { BulkApproveSummary } from './BulkApproveSummary'
import { ReservedLabel } from './BulkApproveButton'
import { bulkActionKeyLabel } from './bulk-model'
import type { BulkApproval } from './use-bulk-approval'

/**
 * The bulk bar over a list of proposals: hidden until one is selected, then
 * the count, Godkänn (armed in place with what it does above it, and pressed
 * again), Avvisa (the reasons above it, one press each), the picks per kind
 * and the note on what a bulk cannot take, and the selection's own links.
 */
export function BulkApproveBar({
  bulk,
  canWrite,
  rejecting,
  title,
  bar = true,
}: {
  bulk: BulkApproval
  canWrite: boolean
  /** A rejection is running on the page (this bar's own included). */
  rejecting: boolean
  /** Why the decisions are locked, for a reader. */
  title?: string
  /** The bar itself is shown; the panels above it stay theirs either way. */
  bar?: boolean
}) {
  const t = useTranslations('pending')
  const selectedCount = bulk.selection.selectedIds.size
  return (
    <>
      {bar && (
        <BulkSelectionBar
          selection={bulk.selection}
          selectableCount={bulk.eligible.length}
          countLabel={t('bulkbar_selected', { count: selectedCount })}
          selectAllLabel={t('select_all_count', { count: bulk.eligible.length })}
          clearLabel={t('deselect')}
          busy={bulk.committing || rejecting}
          barRef={bulk.barRef}
        >
          {/* Both decisions open on the spot, over the bar: Godkänn arms
              in place with what it does above it, and is pressed again;
              Avvisa opens the reasons, one press each. */}
          <Button
            disabled={!canWrite || bulk.committing || rejecting}
            loading={bulk.committing && bulk.runFrom === 'bar'}
            title={title}
            aria-expanded={bulk.armedFrom === 'bar'}
            aria-keyshortcuts={bulk.armedFrom === 'bar' ? 'Enter' : undefined}
            onClick={() => bulk.press('bar')}
          >
            <ReservedLabel {...bulk.labelOf('bar', t('approve_count', { count: selectedCount }), selectedCount)} />
          </Button>
          <Button
            variant="outline"
            disabled={!canWrite || rejecting || bulk.committing}
            title={title}
            aria-expanded={bulk.rejectOpen}
            onClick={bulk.toggleReject}
          >
            {t('reject_count', { count: selectedCount })}
          </Button>
          {/* One menu for the per-type picks and the note on what a bulk
              cannot take, so the bar stays one short row at any count of types. */}
          {(bulk.typeCounts.length >= 2 || bulk.excluded > 0) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className={QUIET_LINK_CLASS}>
                  {t('select_by_type')}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" side="top">
                {bulk.typeCounts.length >= 2 &&
                  bulk.typeCounts.map(([type, count]) => (
                    <DropdownMenuItem key={type} onSelect={() => bulk.selectAllOfType(type)}>
                      {bulkActionKeyLabel(type, t)} ({count})
                    </DropdownMenuItem>
                  ))}
                {bulk.excluded > 0 && (
                  <DropdownMenuLabel className="font-normal text-muted-foreground">
                    {t('bulk_excluded_note', { count: bulk.excluded })}
                  </DropdownMenuLabel>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </BulkSelectionBar>
      )}
      <AnchoredPanel
        anchorRef={bulk.barRef}
        open={bulk.armedFrom === 'bar' && !bulk.spotCheckOpen}
        side="top"
        onDismiss={bulk.closePanel}
        labelledBy={bulk.panelTitleId}
        className="w-[440px]"
      >
        <BulkApproveSummary ops={bulk.selectedOps} titleId={bulk.panelTitleId} />
      </AnchoredPanel>
      <AnchoredPanel
        anchorRef={bulk.barRef}
        open={bulk.rejectOpen && !bulk.spotCheckOpen}
        side="top"
        onDismiss={bulk.closePanel}
        labelledBy={bulk.panelTitleId}
        initialFocus
        className="w-[440px]"
      >
        <div className="space-y-3 p-4">
          <p id={bulk.panelTitleId} className="text-[15px] font-medium text-strong">
            {t('reject_bulk_title', { count: selectedCount })}
          </p>
          <ReviewRejectChips
            preset={null}
            busy={rejecting}
            onReject={(feedback) => void bulk.rejectSelected(feedback)}
            onCancel={bulk.closePanel}
          />
          <RowFailure className="mt-1">{bulk.rejectFailure}</RowFailure>
        </div>
      </AnchoredPanel>
    </>
  )
}
