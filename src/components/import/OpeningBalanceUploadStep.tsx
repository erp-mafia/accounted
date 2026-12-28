'use client'

import { useCallback } from 'react'
import { useTranslations } from 'next-intl'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  ArrowUpTrayIcon,
  ExclamationCircleIcon,
  SpinnerIcon,
  TableCellsIcon,
} from '@/components/icons'
import { FileDropzone } from '@/components/ui/file-dropzone'

interface OpeningBalanceUploadStepProps {
  onFileSelect: (file: File) => void
  /** Go on to the rows with none filled in, for the person who has no file. */
  onStartWithoutFile: () => void
  isLoading: boolean
  error: string | null
  /** Optional action rendered under the error text (e.g. route to the bank importer) */
  errorAction?: { label: string; onClick: () => void }
}

export default function OpeningBalanceUploadStep({
  onFileSelect,
  onStartWithoutFile,
  isLoading,
  error,
  errorAction,
}: OpeningBalanceUploadStepProps) {
  const ACCEPTED_TYPES = '.xlsx,.xls,.csv,.ods'

  const t = useTranslations('import')
  const handleFile = useCallback((file: File) => {
    const ext = file.name.split('.').pop()?.toLowerCase()
    if (!ext || !['xlsx', 'xls', 'csv', 'ods'].includes(ext)) {
      return
    }
    onFileSelect(file)
  }, [onFileSelect])

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('ob_upload_title')}</CardTitle>
        <CardDescription>
          {t('ob_upload_description')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Drop zone */}
        <FileDropzone
          onFile={handleFile}
          accept={ACCEPTED_TYPES}
          disabled={isLoading}
          label={t('ob_upload_choose_file')}
          className="flex flex-col items-center justify-center p-10"
        >
          {isLoading ? (
            <div className="flex flex-col items-center gap-3">
              <SpinnerIcon className="h-5 w-5 animate-spin text-muted-foreground" />
              <p className="text-sm text-muted-foreground">{t('ob_upload_reading')}</p>
            </div>
          ) : (
            <>
              <ArrowUpTrayIcon className="h-5 w-5 text-muted-foreground mb-3" />
              <p className="text-sm font-medium">
                {t('ob_upload_drop')}
              </p>
              <p className="text-sm text-muted-foreground mt-1">
                {t('ob_upload_or')}
              </p>
              {/* The zone is the button: this only looks like one. */}
              <Button variant="outline" className="mt-2" asChild>
                <span>{t('ob_upload_choose')}</span>
              </Button>
              <p className="text-xs text-muted-foreground mt-3">
                {t('ob_upload_formats')}
              </p>
            </>
          )}
        </FileDropzone>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <p className="text-sm text-muted-foreground">{t('ob_upload_by_hand')}</p>
          <Button variant="outline" onClick={onStartWithoutFile} disabled={isLoading}>
            {t('ob_upload_without_file')}
          </Button>
        </div>

        {/* Error */}
        {error && (
          <div className="bg-destructive/8 flex items-start gap-3 rounded-lg px-4 py-3">
            <ExclamationCircleIcon className="h-4 w-4 text-destructive mt-0.5 shrink-0" />
            <div className="space-y-2">
              <p className="text-sm text-destructive">{error}</p>
              {errorAction && (
                <Button variant="outline" onClick={errorAction.onClick}>
                  {errorAction.label}
                </Button>
              )}
            </div>
          </div>
        )}

        {/* Info */}
        <div className="flex items-start gap-3 rounded-lg px-4 py-3 bg-control shadow-raised">
          <TableCellsIcon className="h-4 w-4 text-muted-foreground mt-0.5 shrink-0" />
          <div className="text-sm text-muted-foreground space-y-1">
            <p className="font-medium text-foreground">{t('ob_upload_format_title')}</p>
            <p>
              {t('ob_upload_format_hint')}
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
