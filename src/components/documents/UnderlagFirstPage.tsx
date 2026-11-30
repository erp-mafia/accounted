'use client'

// The card's content for UnderlagHoverPreview: the underlag's first page on
// white paper. Its own module, loaded when a card first opens, so the lists
// that offer the preview do not carry the PDF drawing in their first load.

import { useTranslations } from 'next-intl'
import { DocumentPreview, DrawnPdf } from '@/components/bookkeeping/DocumentPreview'
import { useDocumentMeta } from '@/components/inkorg/FocusDocumentPreview'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { documentPreviewKind } from '@/lib/documents/preview-kind'

/** The paper: white in both themes, a page's shape, the first page at its top. */
const PAPER_CLASS = 'aspect-[210/297] w-full overflow-hidden rounded-sm bg-white'

export default function UnderlagFirstPage({ documentId, label }: { documentId: string; label: string }) {
  const t = useTranslations('underlag_hover_preview')
  const { meta, state } = useDocumentMeta(documentId)
  const kind = meta ? documentPreviewKind(meta.mime) : null
  const failed = <p className="px-1 py-2 text-xs text-muted-foreground">{t('failed')}</p>

  if (state === 'loading') {
    return (
      <LateReveal>
        <Skeleton className="aspect-[210/297] w-full" />
      </LateReveal>
    )
  }
  if (state !== 'ready' || !meta) return failed
  if (kind === 'pdf') {
    // Drawn by the page (pdf.js): white pages and no viewer chrome in a card this small.
    return (
      <div className={PAPER_CLASS}>
        <DrawnPdf src={meta.url} label={label} fallback={failed} className="h-full w-full overflow-hidden" />
      </div>
    )
  }
  if (kind === 'image' || kind === 'html') {
    return (
      <div className={PAPER_CLASS}>
        <DocumentPreview
          src={meta.url}
          kind={kind}
          label={label}
          fallback={failed}
          className="h-full w-full"
          imageClassName="block h-full w-full object-contain object-top"
        />
      </div>
    )
  }
  return <p className="px-1 py-2 text-xs text-muted-foreground">{t('unsupported')}</p>
}
