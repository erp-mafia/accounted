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
import { ARTICLE_BROWSER_MAX_FILE_BYTES } from '@/lib/import/articles/browser-parse'
import { isHostedDeployment } from '@/lib/documents/upload-size'
import { registerParseMaxFileBytes } from '@/lib/import/register-import-flow'

export type RegisterEntity = 'customers' | 'suppliers' | 'articles' | 'employees'

interface RegisterUploadStepProps {
  entity: RegisterEntity
  onFileSelect: (file: File) => void
  isLoading: boolean
  error: string | null
}


const TABLE_EXTENSIONS: readonly string[] = ['xlsx', 'xls', 'csv', 'ods']
/** Anställda also reads a PAXml personnel file, Fortnox Lön's only export of it. */
const EMPLOYEE_EXTENSIONS: readonly string[] = [...TABLE_EXTENSIONS, 'pax', 'xml']

export default function RegisterUploadStep({
  entity,
  onFileSelect,
  isLoading,
  error,
}: RegisterUploadStepProps) {
  const tEmployees = useTranslations('import.register_employees')
  const t = useTranslations('import')
  // Every register reads its words from the catalogue: Anställda from its own
  // namespace, the others from import.register_upload_<entity>_*.
  const copy =
    entity === 'employees'
      ? { title: tEmployees('upload_title'), description: tEmployees('upload_description'), hint: tEmployees('upload_hint') }
      : {
          title: t(`register_upload_${entity}_title`),
          description: t(`register_upload_${entity}_description`),
          hint: t(`register_upload_${entity}_hint`),
        }

  const extensions = entity === 'employees' ? EMPLOYEE_EXTENSIONS : TABLE_EXTENSIONS

  const handleFile = useCallback((file: File) => {
    const ext = file.name.split('.').pop()?.toLowerCase()
    if (!ext || !extensions.includes(ext)) return
    onFileSelect(file)
  }, [onFileSelect, extensions])

  return (
    <Card>
      <CardHeader>
        <CardTitle>{copy.title}</CardTitle>
        <CardDescription>{copy.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <FileDropzone
          onFile={handleFile}
          accept={extensions.map((ext) => `.${ext}`).join(',')}
          disabled={isLoading}
          label={copy.title}
          className="flex flex-col items-center justify-center p-10"
        >
          {isLoading ? (
            <div className="flex flex-col items-center gap-3">
              <SpinnerIcon className="h-5 w-5 animate-spin text-muted-foreground" />
              <p className="text-sm text-muted-foreground">{t('register_upload_reading')}</p>
            </div>
          ) : (
            <>
              <ArrowUpTrayIcon className="h-5 w-5 text-muted-foreground mb-3" />
              <p className="text-sm font-medium">{t('register_upload_drop')}</p>
              <p className="text-sm text-muted-foreground mt-1">{t('register_upload_or')}</p>
              {/* The zone is the button: this only looks like one. */}
              <Button variant="outline" className="mt-2" asChild>
                <span>{t('register_upload_choose')}</span>
              </Button>
              {/* Articles are read in the browser (crm#1383); the rest are posted under the host's body limit. */}
              <p className="text-xs text-muted-foreground mt-3">
                XLSX, XLS, CSV, ODS: max {(entity === 'articles' ? ARTICLE_BROWSER_MAX_FILE_BYTES : registerParseMaxFileBytes(isHostedDeployment())) / 1024 / 1024} MB
              </p>
            </>
          )}
        </FileDropzone>

        {error && (
          <div className="bg-destructive/8 flex items-start gap-3 rounded-lg px-4 py-3">
            <ExclamationCircleIcon className="h-4 w-4 text-destructive mt-0.5 shrink-0" />
            <p className="text-sm text-destructive">{error}</p>
          </div>
        )}

        <div className="flex items-start gap-3 rounded-lg px-4 py-3 bg-control shadow-raised">
          <TableCellsIcon className="h-4 w-4 text-muted-foreground mt-0.5 shrink-0" />
          <div className="text-sm text-muted-foreground space-y-1">
            <p className="font-medium text-foreground">{t('register_upload_format')}</p>
            <p>{copy.hint}</p>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
