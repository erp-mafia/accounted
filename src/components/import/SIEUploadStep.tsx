'use client'

import { useState, useCallback, useEffect } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { FileDropzone } from '@/components/ui/file-dropzone'
import { HelpPopover } from '@/components/ui/help-popover'
import { Progress } from '@/components/ui/progress'
import { Button } from '@/components/ui/button'
import {
  ArrowPathIcon,
  ArrowUpTrayIcon,
  CheckCircleIcon,
  ExclamationCircleIcon,
  SpinnerIcon,
  XCircleIcon,
} from '@/components/icons'
import { hasSIEFileExtension, SIE_FILE_EXTENSIONS_EN, SIE_FILE_EXTENSIONS_SV } from '@/lib/import/sie-file-extensions'

const LOADING_PHASES = [
  { message: 'phase_reading', progress: 10 },
  { message: 'phase_encoding', progress: 30 },
  { message: 'phase_parsing', progress: 55 },
  { message: 'phase_matching', progress: 85 },
] as const

interface SIEUploadStepProps {
  onFileSelect: (file: File) => void
  /** Several files picked at once: a company's fiscal years, imported oldest first (sie-batch.ts). */
  onFilesSelect?: (files: File[]) => void
  isLoading: boolean
  error: string | null
  errorType?: 'duplicate' | 'duplicate_period' | 'validation' | 'parse' | 'network' | 'batch'
  validationErrors?: string[]
  validationWarnings?: string[]
  duplicateImportId?: string | null
  onReplace?: (importId: string) => Promise<void>
  isReplacing?: boolean
}

export default function SIEUploadStep({ onFileSelect, onFilesSelect, isLoading, error, errorType, validationErrors, validationWarnings, duplicateImportId, onReplace, isReplacing }: SIEUploadStepProps) {
  const [selectedFiles, setSelectedFiles] = useState<File[]>([])
  const selectedFile = selectedFiles.length === 1 ? selectedFiles[0] : null
  const [loadingPhase, setLoadingPhase] = useState(0)
  const [fileTypeError, setFileTypeError] = useState<string | null>(null)
  const t = useTranslations('import.sie_upload')
  const extensions = useLocale() === 'en' ? SIE_FILE_EXTENSIONS_EN : SIE_FILE_EXTENSIONS_SV

  // Cycle through loading phases on timers
  useEffect(() => {
    if (!isLoading) {
      setLoadingPhase(0)
      return
    }

    const timers = [
      setTimeout(() => setLoadingPhase(1), 2000),
      setTimeout(() => setLoadingPhase(2), 4000),
      setTimeout(() => setLoadingPhase(3), 7000),
    ]

    return () => timers.forEach(clearTimeout)
  }, [isLoading])

  // No `accept` attribute on the input and no silent rejection here: Safari
  // maps accept extensions to system file types, and unregistered extensions
  // like .sie/.se/.si grey out perfectly valid files in the picker. All
  // filtering happens after selection, with a visible error instead of a dead
  // drop.
  const trySelectFiles = useCallback((files: File[]) => {
    const refused = files.find((file) => !hasSIEFileExtension(file.name))
    if (!refused) {
      setFileTypeError(null)
      setSelectedFiles(files)
      if (files.length > 1 && onFilesSelect) onFilesSelect(files)
      else onFileSelect(files[0])
      return
    }
    if (refused.name.toLowerCase().endsWith('.zip')) {
      setFileTypeError(t('zip_file', { name: refused.name, extensions }))
    } else {
      setFileTypeError(t('unsupported_file', { name: refused.name, extensions }))
    }
  }, [onFileSelect, onFilesSelect, t, extensions])
  const trySelectFile = useCallback((file: File) => trySelectFiles([file]), [trySelectFiles])

  const phase = LOADING_PHASES[loadingPhase]

  // Full-card takeover while analyzing the file
  if (isLoading && selectedFiles.length > 0) {
    return (
      <div className="space-y-6">
        <Card>
          <CardContent>
            <div className="flex flex-col items-center text-center space-y-6">
              <SpinnerIcon className="h-5 w-5 text-muted-foreground animate-spin" />
              <div className="space-y-1">
                <p className="font-medium text-lg">{t(phase.message)}</p>
                <p className="text-sm text-muted-foreground">
                  {selectedFile
                    ? `${selectedFile.name} (${(selectedFile.size / 1024).toFixed(1)} KB)`
                    : t('reading_files', { count: selectedFiles.length })}
                </p>
              </div>
              <Progress value={phase.progress} className="w-64 mx-auto" />
              <p className="text-xs text-muted-foreground">
                {t('stay_on_page')}
              </p>
            </div>
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ArrowUpTrayIcon className="h-5 w-5" />
            {t('title')}
            {/* Format primer and per-system export paths live behind the "?"
                (convention 7), not as three info cards under the drop zone. */}
            <HelpPopover className="shrink-0">
              <div className="space-y-3">
                <p>{t('help_export')}</p>
                <p>{t('help_format')}</p>
                <ul className="space-y-1">
                  <li>{t.rich('help_sie4', { strong: (chunks) => <strong>{chunks}</strong> })}</li>
                  <li>{t.rich('help_sie1', { strong: (chunks) => <strong>{chunks}</strong> })}</li>
                </ul>
                <div className="space-y-1">
                  <p className="font-medium">{t('help_how_to')}</p>
                  {/* The menu names are the source systems' own, Swedish in both locales. */}
                  <p>{t('help_fortnox')}</p>
                  <p>{t('help_visma')}</p>
                  <p>{t('help_bokio')}</p>
                </div>
              </div>
            </HelpPopover>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {/* Drop zone */}
          {/* No accept attribute: see trySelectFile. */}
          <FileDropzone
            onFile={trySelectFile}
            onFiles={onFilesSelect ? trySelectFiles : undefined}
            disabled={isLoading}
            invalid={!!(error || fileTypeError)}
            label={t('choose_file')}
            className="relative p-8 text-center"
          >

            {selectedFiles.length > 0 ? (
              <div className="space-y-4">
                <CheckCircleIcon className="mx-auto h-5 w-5 text-success" />
                <div>
                  <p className="font-medium">{selectedFile ? selectedFile.name : t('files_chosen', { count: selectedFiles.length })}</p>
                  {selectedFile && (
                    <p className="text-sm text-muted-foreground">
                      {(selectedFile.size / 1024).toFixed(1)} KB
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <ArrowUpTrayIcon className="mx-auto h-5 w-5 text-muted-foreground" />
                <div>
                  <p className="font-medium hidden sm:block">{t('drop_here')}</p>
                  <p className="font-medium sm:hidden">{t('tap_to_choose')}</p>
                  <p className="text-sm text-muted-foreground hidden sm:block">{t('or_click')}</p>
                  <p className="text-sm text-muted-foreground sm:hidden">{t('extensions_files', { extensions })}</p>
                </div>
              </div>
            )}
          </FileDropzone>

          {onFilesSelect && (
            <p className="mt-3 text-sm text-muted-foreground">{t('several_years_hint')}</p>
          )}

          {/* Rejected file type (client-side, before upload) */}
          {fileTypeError && (
            <div className="bg-destructive/8 mt-4 p-4 rounded-lg flex gap-3">
              <ExclamationCircleIcon className="h-5 w-5 flex-shrink-0 mt-0.5 text-destructive" />
              <div className="space-y-1.5 min-w-0">
                <p className="font-medium text-destructive">{t('file_unusable')}</p>
                <p className="text-sm text-muted-foreground">{fileTypeError}</p>
              </div>
            </div>
          )}

          {/* Error display */}
          {error && (
            <div className="mt-4 space-y-3">
              <div className={`p-4 rounded-lg flex gap-3 ${
                errorType === 'duplicate' || errorType === 'duplicate_period'
                  ? 'bg-muted/30 border border-border'
                  : 'bg-destructive/8'
              }`}>
                <ExclamationCircleIcon className={`h-5 w-5 flex-shrink-0 mt-0.5 ${
                  errorType === 'duplicate' || errorType === 'duplicate_period'
                    ? 'text-warning'
                    : 'text-destructive'
                }`} />
                <div className="space-y-1.5 min-w-0">
                  <p className={`font-medium ${
                    errorType === 'duplicate' || errorType === 'duplicate_period'
                      ? 'text-warning'
                      : 'text-destructive'
                  }`}>
                    {t(errorType ? `error_${errorType}` : 'error_generic')}
                  </p>
                  <p className="text-sm text-muted-foreground">{error}</p>

                  {/* Actionable guidance */}
                  <div className="text-sm text-muted-foreground pt-1 border-t-hairline mt-2">
                    {(errorType === 'duplicate' || errorType === 'duplicate_period') && (
                      <div className="space-y-2">
                        <p>{t('duplicate_help')}</p>
                        {duplicateImportId && onReplace && (
                          <Button
                            variant="outline"
                            className="border-border text-warning hover:bg-secondary/60"
                            loading={isReplacing}
                            onClick={(e) => {
                              e.stopPropagation()
                              onReplace(duplicateImportId)
                            }}
                          >
                            {isReplacing ? (
                              t('replacing')
                            ) : (
                              <><ArrowPathIcon className="h-4 w-4" />{t('replace')}</>
                            )}
                          </Button>
                        )}
                      </div>
                    )}
                    {errorType === 'validation' && (
                      <p>{t('validation_help')}</p>
                    )}
                    {errorType === 'parse' && (
                      <p>{t('parse_help')}</p>
                    )}
                    {errorType === 'network' && (
                      <p>{t('network_help')}</p>
                    )}
                    {errorType === 'batch' && (
                      <p>{t('batch_help')}</p>
                    )}
                  </div>
                </div>
              </div>

              {/* Validation errors list */}
              {validationErrors && validationErrors.length > 0 && (
                <div className="bg-destructive/8 p-4 rounded-lg space-y-2">
                  <p className="text-sm font-medium text-destructive">{t('blocking_errors', { count: validationErrors.length })}</p>
                  <div className="space-y-1.5 max-h-48 overflow-y-auto">
                    {validationErrors.map((err, i) => (
                      <div key={i} className="text-sm flex gap-2">
                        <XCircleIcon className="h-4 w-4 text-destructive flex-shrink-0 mt-0.5" />
                        <span className="text-muted-foreground">{err}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Validation warnings list */}
              {validationWarnings && validationWarnings.length > 0 && (
                <div className="p-4 rounded-lg space-y-2 bg-control shadow-raised">
                  <p className="text-sm font-medium text-warning">{t('warnings', { count: validationWarnings.length })}</p>
                  <div className="space-y-1.5 max-h-32 overflow-y-auto">
                    {validationWarnings.map((warn, i) => (
                      <div key={i} className="text-sm flex gap-2">
                        <ExclamationCircleIcon className="h-4 w-4 text-warning flex-shrink-0 mt-0.5" />
                        <span className="text-muted-foreground">{warn}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
