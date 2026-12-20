'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import Link from 'next/link'
import { PaperClipIcon, SpinnerIcon } from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { useToast } from '@/components/ui/use-toast'
import { openDeferredTab } from '@/lib/browser/deferred-tab'
import { useBranding } from '@/lib/branding/brand-context'

interface Props {
  documentId: string | null | undefined
  /** The booked tx's journal entry: link target when the underlag lives only
   *  at verifikat level (multi-doc entries, booking-dialog uploads). */
  journalEntryId?: string | null
  /** Underlag exists on the journal entry even though no doc is pinned to the
   *  transaction row (computeJeUnderlagStatus === 'has'). */
  hasJeDoc?: boolean
  /** Booked, requires underlag, has none (computeJeUnderlagStatus === 'missing'). */
  missing?: boolean
  /**
   * Booked on an imported verifikat without an underlag here
   * (computeJeUnderlagStatus === 'imported'): its underlag is kept in the
   * earlier system, so it reads as that, never as missing.
   */
  earlierSystem?: boolean
  /** Opens the attach dialog from the negative state. Omit for viewers:
   *  the badge then renders non-interactive. */
  onAttach?: () => void
  /** On the visible word beside an attached underlag's icon: hide it where the
   *  row is short of room. The aria-label and title still say it. */
  labelClassName?: string
  className?: string
}

const badgeClass = 'h-4 gap-1 px-1.5 py-0 text-xs font-normal'
// Enlarges the hit area beyond the 16px badge without shifting layout: as wide
// as its line at most, plus the padding it reaches out with.
const hitAreaClass = 'max-w-[calc(100%+0.5rem)] shrink-0 p-1 -m-1'

/**
 * Per-row underlag status for the /transactions lists.
 *
 * - Pinned doc (transactions.document_id): clickable badge that fetches a
 *   signed URL and opens the document in a new tab.
 * - Verifikat-level doc only: same badge, links to the verifikat page (which
 *   lists all attachments: handles multi-doc without a per-row fetch).
 * - Missing on a booked row: discreet outline badge that doubles as the
 *   attach affordance when onAttach is provided.
 * - Booked on an imported verifikat without an underlag here: a quiet badge
 *   saying the underlag is in the earlier system, not missing.
 */
export function TransactionAttachmentIndicator({
  documentId,
  journalEntryId,
  hasJeDoc,
  missing,
  earlierSystem,
  onAttach,
  labelClassName,
  className,
}: Props) {
  const t = useTranslations('tx_underlag')
  const tCommon = useTranslations('common')
  const { appName } = useBranding()
  const { toast } = useToast()
  const [isLoading, setIsLoading] = useState(false)

  const handleOpen = async (e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    if (isLoading || !documentId) return
    setIsLoading(true)
    // Pre-open inside the click's user activation: a window.open after the
    // await is popup-blocked when the signed-URL fetch is slow.
    const tab = openDeferredTab(tCommon('loading'))
    try {
      const res = await fetch(`/api/documents/${documentId}`)
      if (!res.ok) {
        tab.close()
        toast({ title: t('open_failed'), variant: 'destructive' })
        return
      }
      const { data } = await res.json()
      if (!data?.download_url || !tab.navigate(data.download_url)) {
        tab.close()
        toast({
          title: t('open_failed'),
          description: tab.blocked ? tCommon('popup_blocked_description', { appName }) : undefined,
          variant: 'destructive',
        })
      }
    } catch {
      tab.close()
      toast({ title: t('open_failed'), variant: 'destructive' })
    } finally {
      setIsLoading(false)
    }
  }

  if (documentId) {
    return (
      <button
        type="button"
        onClick={handleOpen}
        title={t('attached_title')}
        aria-label={t('attached_aria')}
        className={cn(hitAreaClass, className)}
      >
        <Badge variant="secondary" className={badgeClass}>
          {isLoading ? (
            <SpinnerIcon className="h-3 w-3 animate-spin" />
          ) : (
            <PaperClipIcon className="h-3 w-3" />
          )}
          <span className={labelClassName}>{t('attached_label')}</span>
        </Badge>
      </button>
    )
  }

  if (hasJeDoc && journalEntryId) {
    return (
      <Link
        href={`/bookkeeping/${journalEntryId}`}
        title={t('attached_title')}
        aria-label={t('attached_aria')}
        onClick={(e) => e.stopPropagation()}
        className={cn(hitAreaClass, className)}
      >
        <Badge variant="secondary" className={badgeClass}>
          <PaperClipIcon className="h-3 w-3" />
          <span className={labelClassName}>{t('attached_label')}</span>
        </Badge>
      </Link>
    )
  }

  if (earlierSystem) {
    return (
      <span className={cn('max-w-full shrink-0', className)} title={t('earlier_system_title')}>
        <Badge variant="outline" className={cn(badgeClass, 'max-w-full text-muted-foreground')}>
          <span className="truncate">{t('earlier_system_label')}</span>
        </Badge>
      </span>
    )
  }

  if (missing) {
    const badge = (
      <Badge variant="outline" className={cn(badgeClass, 'max-w-full text-muted-foreground')}>
        <PaperClipIcon className="h-3 w-3 shrink-0" />
        <span className="truncate">{t('missing_label')}</span>
      </Badge>
    )
    if (!onAttach) return <span className={cn('max-w-full shrink-0', className)}>{badge}</span>
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          e.preventDefault()
          onAttach()
        }}
        title={t('missing_title')}
        aria-label={t('missing_title')}
        className={cn(hitAreaClass, className)}
      >
        {badge}
      </button>
    )
  }

  return null
}
