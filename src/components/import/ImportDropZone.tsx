'use client'

import { useCallback, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ArrowUpTrayIcon, DocumentTextIcon, SpinnerIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { FileDropzone } from '@/components/ui/file-dropzone'
import type { CsvDataEntity } from '@/lib/import/register-import-link'
import { SIE_FILE_EXTENSIONS_EN, SIE_FILE_EXTENSIONS_SV } from '@/lib/import/sie-file-extensions'

/** The import a dropped file opens, as the import page names its modes. */
export type ImportDropTarget =
  | { mode: 'sie' | 'bank' | 'skattekonto' | 'kustom' | 'underlag' }
  | { mode: 'csv_data'; entity: CsvDataEntity }

type RefusalReason = 'sie_misnamed' | 'archive' | 'unsupported' | 'several' | 'unreadable'

type ZoneState =
  | { step: 'idle' }
  | { step: 'reading'; files: File[] }
  /** Rows no reader claims: the person says what they are. */
  | { step: 'ask'; file: File; spreadsheet: boolean }
  /** PDFs or pictures. */
  | { step: 'underlag'; files: File[] }
  | { step: 'refused'; files: File[]; reason: RefusalReason }

const REFUSAL_KEY: Record<RefusalReason, string> = {
  sie_misnamed: 'drop_refused_sie_misnamed',
  archive: 'drop_refused_archive',
  unsupported: 'drop_refused_unsupported',
  several: 'drop_refused_several',
  unreadable: 'drop_refused_unreadable',
}

/** What a table of rows can be, in the order the choices are offered. */
const REGISTER_CHOICES: readonly CsvDataEntity[] = ['opening_balance', 'customers', 'suppliers', 'articles', 'employees']

/**
 * The import page's one way in for a file: drop it or pick it, and the import
 * that reads it opens with the file in hand (lib/import/classify-file.ts
 * chooses, by the readers' own detection). SIE files of several fiscal years
 * go together. A file no reader claims is never guessed at: the zone asks what
 * it holds, or says why it cannot be imported.
 */
export function ImportDropZone({
  disabled = false,
  lockTitle,
  onOpen,
}: {
  disabled?: boolean
  /** Hover text while the zone is locked (why it is locked). */
  lockTitle?: string
  /** Open an import; `files` is empty where the import picks its own. */
  onOpen: (target: ImportDropTarget, files: File[]) => void
}) {
  const t = useTranslations('import')
  const tEntity = useTranslations('import.csv_data_entity')
  const extensions = useLocale() === 'en' ? SIE_FILE_EXTENSIONS_EN : SIE_FILE_EXTENSIONS_SV
  const [state, setState] = useState<ZoneState>({ step: 'idle' })

  const take = useCallback(
    async (files: File[]) => {
      setState({ step: 'reading', files })
      try {
        // Loaded on the first file: the page itself carries no parser.
        const { classifyImportFile, classifyImportFiles, IMPORT_FILE_HEAD_BYTES } = await import('@/lib/import/classify-file')
        const verdict = classifyImportFiles(
          await Promise.all(
            files.map(async (file) =>
              classifyImportFile({
                filename: file.name,
                mimeType: file.type,
                head: await file.slice(0, IMPORT_FILE_HEAD_BYTES).arrayBuffer(),
              }),
            ),
          ),
        )
        switch (verdict.kind) {
          case 'sie':
          case 'bank':
          case 'skattekonto':
            onOpen({ mode: verdict.kind }, files)
            return
          case 'employees':
            onOpen({ mode: 'csv_data', entity: 'employees' }, files)
            return
          case 'table':
            setState({ step: 'ask', file: files[0], spreadsheet: verdict.spreadsheet })
            return
          case 'underlag':
            setState({ step: 'underlag', files })
            return
          default:
            setState({ step: 'refused', files, reason: verdict.kind })
        }
      } catch {
        setState({ step: 'refused', files, reason: 'unreadable' })
      }
    },
    [onOpen],
  )

  const reset = () => setState({ step: 'idle' })
  const nameOf = (files: File[]) => (files.length === 1 ? files[0].name : t('sie_upload.files_chosen', { count: files.length }))

  if (state.step === 'ask') {
    const { file, spreadsheet } = state
    return (
      <Card variant="object" className="flex min-h-44 flex-col justify-center gap-4 p-6">
        <FileLine name={file.name} sentence={t('drop_ask')} />
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => onOpen({ mode: 'bank' }, [file])}>
            {t('bankfile_title')}
          </Button>
          {REGISTER_CHOICES.map((entity) => (
            <Button key={entity} variant="outline" onClick={() => onOpen({ mode: 'csv_data', entity }, [file])}>
              {tEntity(entity)}
            </Button>
          ))}
          {/* Read as text only: neither import takes a workbook. */}
          {!spreadsheet && (
            <>
              <Button variant="outline" onClick={() => onOpen({ mode: 'skattekonto' }, [file])}>
                {t('skattekonto_title')}
              </Button>
              <Button variant="outline" onClick={() => onOpen({ mode: 'kustom' }, [file])}>
                {t('kustom_title')}
              </Button>
            </>
          )}
          <Button variant="ghost" onClick={reset}>
            {t('drop_change_file')}
          </Button>
        </div>
      </Card>
    )
  }

  if (state.step === 'underlag') {
    return (
      <Card variant="object" className="flex min-h-44 flex-col justify-center gap-4 p-6">
        <FileLine name={nameOf(state.files)} sentence={t('drop_underlag')} />
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => onOpen({ mode: 'underlag' }, [])}>
            {t('underlag_title')}
          </Button>
          <Button variant="ghost" onClick={reset}>
            {t('drop_change_file')}
          </Button>
        </div>
      </Card>
    )
  }

  const reading = state.step === 'reading'
  return (
    <div className="space-y-2" title={disabled ? lockTitle : undefined}>
      <FileDropzone
        onFile={(file) => void take([file])}
        onFiles={(files) => void take(files)}
        disabled={disabled || reading}
        invalid={state.step === 'refused'}
        label={t('drop_label')}
        className="flex min-h-44 flex-col items-center justify-center gap-1 px-6 py-8 text-center"
      >
        {reading ? (
          <>
            <SpinnerIcon className="h-5 w-5 animate-spin text-muted-foreground" aria-hidden="true" />
            <p className="mt-1 text-sm text-muted-foreground" data-ph-mask="">
              {state.files.length === 1
                ? t('drop_reading', { name: state.files[0].name })
                : t('sie_upload.reading_files', { count: state.files.length })}
            </p>
          </>
        ) : (
          <>
            <ArrowUpTrayIcon className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
            <p className="mt-1 text-[15px] font-medium leading-[22px] text-strong">
              <span className="hidden sm:inline">{t('drop_title')}</span>
              <span className="sm:hidden">{t('drop_title_touch')}</span>
            </p>
            <p className="text-sm text-muted-foreground">{t('drop_hint')}</p>
          </>
        )}
      </FileDropzone>
      {state.step === 'refused' && (
        <p role="alert" className="text-sm text-destructive" data-ph-mask="">
          {t(REFUSAL_KEY[state.reason], {
            name: state.files.map((file) => file.name).join(', '),
            extensions,
            count: state.files.length,
          })}
        </p>
      )}
    </div>
  )
}

/** The file as the single object the question is about: its name, then one sentence. */
function FileLine({ name, sentence }: { name: string; sentence: string }) {
  return (
    <div className="flex items-start gap-3">
      <DocumentTextIcon className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0">
        <p className="truncate text-[15px] font-medium leading-[22px] text-strong" data-ph-mask="">
          {name}
        </p>
        <p className="text-sm text-muted-foreground">{sentence}</p>
      </div>
    </div>
  )
}
