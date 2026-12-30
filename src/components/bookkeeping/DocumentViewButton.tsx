'use client'

import { useTranslations } from 'next-intl'
import { UUID_RE } from '@/lib/invariants/uuid'
import { ArrowTopRightOnSquareIcon, PaperClipIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/use-toast'
import { useBranding } from '@/lib/branding/brand-context'

interface DocumentViewButtonProps {
  documentId: string
  label?: string
  className?: string
  /**
   * An icon-sm button with the label as its aria-label and tooltip, for a
   * top bar where the document is one action among several.
   */
  iconOnly?: boolean
}


/**
 * Opens a document in the browser through the same-origin inline proxy
 * (/api/documents/:id/inline), which serves it with
 * `Content-Disposition: inline`: PDFs land in the browser's viewer and images
 * render, instead of the file dropping into the Downloads folder (#1190).
 *
 * The proxy authorizes with the caller's own client before the service-role
 * client reads the bucket, and no URL has to be minted first: navigation
 * happens straight from the click, so there is nothing for a popup blocker to
 * catch (the previous signed-URL fetch needed openDeferredTab for exactly that
 * reason). The browser's own viewer still offers saving the file.
 */
export function DocumentViewButton({ documentId, label: labelProp, className, iconOnly = false }: DocumentViewButtonProps) {
  const { toast } = useToast()
  const { appName } = useBranding()

  const t = useTranslations('common')
  const label = labelProp ?? t('view_document')
  const handleClick = () => {
    // documentId originates from staged preview_data (Record<string, unknown>);
    // validate the shape before interpolating into the URL so a malformed
    // payload can't point the tab at another internal endpoint.
    if (!UUID_RE.test(documentId)) {
      toast({
        title: t('document_open_invalid_title'),
        description: t('document_open_invalid_description'),
        variant: 'destructive',
      })
      return
    }

    // window.open() returns null BY SPEC when 'noopener' is in the features
    // string, even on success, so passing it here made this toast fire on
    // every successful open. Open with a real return value and sever the
    // reverse channel manually (same pattern as lib/browser/deferred-tab.ts).
    const tab = window.open(`/api/documents/${documentId}/inline`, '_blank')
    if (tab) {
      tab.opener = null
    } else {
      toast({
        title: t('document_open_failed_title'),
        description: t('document_open_popup_blocked', { app: appName }),
        variant: 'destructive',
      })
    }
  }

  if (iconOnly) {
    return (
      <Button
        type="button"
        variant="outline"
        size="icon"
        onClick={handleClick}
        className={className}
        aria-label={label}
        title={label}
      >
        {/* Icon-only, the glyph names the thing (the attached underlag);
            the tooltip says it opens. */}
        <PaperClipIcon className="h-4 w-4" aria-hidden />
      </Button>
    )
  }

  return (
    <Button
      type="button"
      variant="outline"
      onClick={handleClick}
      className={className}
    >
      {/* It opens a new tab, which is what this glyph says; the eye it
          replaced reads as a show/hide toggle (crm#1003). */}
      <ArrowTopRightOnSquareIcon className="h-4 w-4" aria-hidden />
      {label}
    </Button>
  )
}
