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

const COPY: Record<Exclude<RegisterEntity, 'employees'>, { title: string; description: string; hint: string }> = {
  customers: {
    title: 'Ladda upp fil med kunder',
    description:
      'Ladda upp en Excel- eller CSV-fil med ditt kundregister. Filen bör innehålla minst en kolumn med kundnamn.',
    hint:
      'Vanliga kolumner identifieras automatiskt: t.ex. "Namn", "Orgnr", "E-post", "Telefon", "Adress", "Postort".',
  },
  suppliers: {
    title: 'Ladda upp fil med leverantörer',
    description:
      'Ladda upp en Excel- eller CSV-fil med ditt leverantörsregister. Filen bör innehålla minst en kolumn med leverantörsnamn.',
    hint:
      'Vanliga kolumner identifieras automatiskt: t.ex. "Namn", "Orgnr", "Bankgiro", "Plusgiro", "IBAN", "E-post".',
  },
  articles: {
    title: 'Ladda upp fil med artiklar',
    description:
      'Ladda upp en Excel- eller CSV-fil med ditt artikelregister. Filen bör innehålla minst en kolumn med benämning. Filer exporterade från Fortnox, Visma och Bokio känns igen automatiskt.',
    hint:
      'Vanliga kolumner identifieras automatiskt: t.ex. "Benämning", "Artikelnummer", "Pris", "Moms", "Enhet", "Försäljningskonto".',
  },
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
  // Anställda reads its words from the catalogue; the older registers still
  // carry theirs here.
  const copy =
    entity === 'employees'
      ? { title: tEmployees('upload_title'), description: tEmployees('upload_description'), hint: tEmployees('upload_hint') }
      : COPY[entity]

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
              <p className="text-sm text-muted-foreground">Läser fil och identifierar kolumner…</p>
            </div>
          ) : (
            <>
              <ArrowUpTrayIcon className="h-5 w-5 text-muted-foreground mb-3" />
              <p className="text-sm font-medium">Dra och släpp din fil här</p>
              <p className="text-sm text-muted-foreground mt-1">eller</p>
              {/* The zone is the button: this only looks like one. */}
              <Button variant="outline" className="mt-2" asChild>
                <span>Välj fil</span>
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
            <p className="font-medium text-foreground">Filformat</p>
            <p>{copy.hint}</p>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
