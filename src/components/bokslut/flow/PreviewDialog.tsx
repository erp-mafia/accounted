'use client'

import { useTranslations } from 'next-intl'
import { ArrowDownTrayIcon } from '@/components/icons'
import { DocumentPreview } from '@/components/bookkeeping/DocumentPreview'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'

/**
 * Förhandsgranska: the årsredovisning as the PDF prints it right now, the
 * live draft or, once a version is locked, that version. The same file the
 * paper filing prints (GET .../arsredovisning/pdf).
 */
export function PreviewDialog({
  open,
  onOpenChange,
  src,
  title,
  status,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  src: string
  title: string
  status: string
}) {
  const t = useTranslations('annualReportFlow.preview')
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="document" className="flex h-[calc(100dvh-4rem)] flex-col gap-0 p-0">
        <div className="flex h-14 shrink-0 items-center gap-2.5 border-b-hairline pr-12 pl-5">
          <DialogTitle className="text-sm font-medium text-strong">{title}</DialogTitle>
          <Badge variant="default">{status}</Badge>
          <Button asChild variant="outline" size="toolbar" className="ml-auto">
            <a href={src} download>
              <ArrowDownTrayIcon className="h-3.5 w-3.5" aria-hidden="true" />
              {t('download')}
            </a>
          </Button>
        </div>
        {open ? (
          <DocumentPreview
            src={src}
            kind="pdf"
            label={title}
            className="min-h-0 w-full flex-1 bg-muted/40"
            fallback={
              <p className="p-6 text-[13px] text-muted-foreground">
                <a href={src} target="_blank" rel="noreferrer" className="font-medium text-foreground hover:underline">
                  {t('open')}
                </a>
              </p>
            }
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
