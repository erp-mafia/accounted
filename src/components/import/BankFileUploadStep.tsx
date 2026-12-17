'use client'

import { useState, useCallback } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { FileDropzone } from '@/components/ui/file-dropzone'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  ArrowUpTrayIcon,
  BuildingLibraryIcon,
  CheckCircleIcon,
  DocumentTextIcon,
  ExclamationCircleIcon,
  SpinnerIcon,
} from '@/components/icons'
import { bankLogoUrl } from '@/lib/cash-accounts/bank-logos'
import { useFormat } from '@/lib/hooks/use-format'
import type { BankFileFormatId } from '@/lib/import/bank-file/types'

const FORMAT_NAMES: Record<string, string> = {
  nordea: 'Nordea',
  nordea_business: 'Nordea Företag',
  seb: 'SEB',
  swedbank: 'Swedbank',
  handelsbanken: 'Handelsbanken',
  lansforsakringar: 'Länsförsäkringar',
  ica_banken: 'ICA Banken',
  skandia: 'Skandia',
  lunar: 'Lunar',
  northmill: 'Northmill',
  avanza: 'Avanza',
  wise: 'Wise',
  mynt: 'Mynt',
  paypal: 'PayPal',
  pleo: 'Pleo',
  generic_csv: 'CSV',
  camt053: 'ISO 20022 camt.053',
  bokio: 'Bokio (PDF)',
}

/**
 * Where each bank keeps its export, in the `import` namespace: shown under
 * the Bank/format select for the chosen bank only.
 */
const EXPORT_PATH_KEYS: Partial<Record<BankFileFormatId, string>> = {
  nordea: 'bank_export_nordea',
  seb: 'bank_export_seb',
  swedbank: 'bank_export_swedbank',
  handelsbanken: 'bank_export_handelsbanken',
  lansforsakringar: 'bank_export_lansforsakringar',
  ica_banken: 'bank_export_ica_banken',
  skandia: 'bank_export_skandia',
  lunar: 'bank_export_lunar',
  northmill: 'bank_export_northmill',
  avanza: 'bank_export_avanza',
  mynt: 'bank_export_mynt',
  paypal: 'bank_export_paypal',
  pleo: 'bank_export_pleo',
}

interface BankFileUploadStepProps {
  onFileSelect: (file: File, formatOverride?: BankFileFormatId, origin?: { fetched?: boolean }) => void
  isLoading: boolean
  error: string | null
  errorTitle?: string | null
  /** A neutral note shown above the bank fetches (a fetch that brought nothing new). */
  info?: string | null
  detectedFormat?: string | null
  detectedFormatName?: string | null
  /** The uploaded file was recognized as a Skatteverket skattekontoutdrag. */
  skattekontoDetected?: boolean
}

export default function BankFileUploadStep({
  onFileSelect,
  isLoading,
  error,
  errorTitle,
  info,
  detectedFormat,
  detectedFormatName,
  skattekontoDetected,
}: BankFileUploadStepProps) {
  const { formatFileSize } = useFormat()
  const t = useTranslations('import')
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [formatOverride, setFormatOverride] = useState<BankFileFormatId | undefined>(undefined)

  // A format named for a bank or a card platform shows its logo (bankLogoUrl), in
  // the list and on the found file's badge; the rest show their name alone, so
  // the closed picker never starts with an empty slot.
  const formatItem = (value: string, label: string, logoName: string = label) => {
    const logo = bankLogoUrl(logoName)
    return (
      <SelectItem key={value} value={value}>
        <span className="inline-flex items-center gap-2">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {logo && <img src={logo} alt="" className="h-4 w-4 shrink-0 rounded-sm bg-white object-contain" />}
          {label}
        </span>
      </SelectItem>
    )
  }
  const detectedLogo = detectedFormat
    ? bankLogoUrl(detectedFormatName, FORMAT_NAMES[detectedFormat], detectedFormat)
    : null

  // A BG Max file (Bankgirot's deposit specification, crm#1170) comes as
  // .txt, .bgm, .dat or with no extension at all: the content decides what it is.
  // Excel (.xls/.xlsx): some banks give account history only as a workbook,
  // Länsförsäkringar's kontoutdrag one file per month (crm#1236).
  const acceptedExtensions = '.csv,.txt,.xml,.bgm,.bgmax,.dat,.xls,.xlsx,.pdf'

  // One rule for a dropped and a picked file: the picker's accept filter can
  // be switched to "all files", and a dropped file never had it.
  const handleFile = useCallback((file: File) => {
    const name = file.name.toLowerCase()
    const extension = name.includes('.') ? name.slice(name.lastIndexOf('.')) : ''
    if (!['.csv', '.txt', '.xml', '.bgm', '.bgmax', '.dat', '.xls', '.xlsx', '.pdf', ''].includes(extension)) return
    setSelectedFile(file)
    onFileSelect(file, formatOverride)
  }, [onFileSelect, formatOverride])

  const exportPathKey = formatOverride ? EXPORT_PATH_KEYS[formatOverride] : undefined

  const handleFormatChange = (value: string) => {
    const format = value === 'auto' ? undefined : value as BankFileFormatId
    setFormatOverride(format)
    if (selectedFile) {
      onFileSelect(selectedFile, format)
    }
  }

  return (
    <div className="space-y-6">
      {info && (
        <p role="status" className="rounded-lg border bg-muted/40 p-4 text-sm">{info}</p>
      )}
      {/* Avanza and Northmill are synced per account (Synka on Transaktioner and Konton), not here. */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ArrowUpTrayIcon className="h-5 w-5" />
            {t('bank_upload_title')}
          </CardTitle>
          <CardDescription>{t('bgmax_upload_hint')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Format override, with the chosen bank's export path under it */}
          <div className="space-y-2">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
              <label className="text-sm font-medium whitespace-nowrap">{t('bank_format_label')}</label>
              <Select
                value={formatOverride || 'auto'}
                onValueChange={handleFormatChange}
              >
                <SelectTrigger className="w-full sm:w-64">
                  <SelectValue placeholder={t('bank_format_auto')} />
                </SelectTrigger>
                <SelectContent>
                  {formatItem('auto', t('bank_format_auto'))}
                  {formatItem('nordea', 'Nordea')}
                  {formatItem('nordea_business', 'Nordea Företag')}
                  {formatItem('seb', 'SEB')}
                  {formatItem('swedbank', 'Swedbank')}
                  {formatItem('handelsbanken', 'Handelsbanken')}
                  {formatItem('lansforsakringar', 'Länsförsäkringar')}
                  {formatItem('ica_banken', 'ICA Banken')}
                  {formatItem('skandia', 'Skandia')}
                  {formatItem('lunar', 'Lunar')}
                  {formatItem('northmill', 'Northmill')}
                  {formatItem('avanza', 'Avanza')}
                  {formatItem('wise', 'Wise')}
                  {formatItem('wise_statement', t('bank_format_wise_statement'), 'Wise')}
                  {formatItem('mynt', 'Mynt')}
                  {formatItem('paypal', 'PayPal')}
                  {formatItem('pleo', 'Pleo')}
                  {formatItem('camt053', 'ISO 20022 camt.053 (XML)')}
                  {formatItem('generic_csv', t('bank_format_generic_csv'))}
                </SelectContent>
              </Select>
            </div>
            {exportPathKey && <p className="text-xs text-muted-foreground">{t(exportPathKey)}</p>}
          </div>

          {/* Drop zone */}
          <FileDropzone
            onFile={handleFile}
            accept={acceptedExtensions}
            disabled={isLoading}
            invalid={!!error}
            label={t('bank_upload_choose_file')}
            className="relative p-8 text-center"
          >

            {isLoading ? (
              <div className="space-y-4">
                <DocumentTextIcon className="mx-auto h-5 w-5 text-muted-foreground" />
                <div className="flex items-center justify-center gap-2 text-muted-foreground">
                  <SpinnerIcon className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  {t('bank_upload_analyzing')}
                </div>
              </div>
            ) : selectedFile && detectedFormat ? (
              <div className="space-y-4">
                <CheckCircleIcon className="mx-auto h-5 w-5 text-success" />
                <div>
                  <p className="font-medium">{selectedFile.name}</p>
                  <p className="text-sm text-muted-foreground">
                    {formatFileSize(selectedFile.size)}
                  </p>
                  <Badge variant="secondary" className="mt-2">
                    {detectedLogo ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={detectedLogo} alt="" className="mr-1 h-3.5 w-3.5 rounded-sm bg-white object-contain" />
                    ) : (
                      <BuildingLibraryIcon className="mr-1 h-3 w-3" />
                    )}
                    {detectedFormat === 'wise_statement'
                      ? t('bank_format_wise_statement')
                      : detectedFormat === 'generic_csv'
                        ? t('bank_format_generic_csv')
                        : detectedFormatName || FORMAT_NAMES[detectedFormat] || detectedFormat}
                  </Badge>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <ArrowUpTrayIcon className="mx-auto h-5 w-5 text-muted-foreground" />
                <div>
                  <p className="font-medium hidden sm:block">{t('bank_upload_drop')}</p>
                  <p className="font-medium sm:hidden">{t('bank_upload_tap')}</p>
                  <p className="text-sm text-muted-foreground">
                    {t('bank_upload_formats')}
                  </p>
                </div>
              </div>
            )}
          </FileDropzone>

          {/* Skattekonto redirect: not an error, a pointer to the right flow */}
          {skattekontoDetected && (
            <div className="p-4 rounded-lg flex gap-3 bg-control shadow-raised">
              <ExclamationCircleIcon className="h-5 w-5 text-warning flex-shrink-0 mt-0.5" />
              <div className="text-sm">
                <p className="font-medium">{t('skattekonto_detected_title')}</p>
                <p className="mt-1 text-muted-foreground">
                  {t('skattekonto_detected_body')}{' '}
                  <Link href="/import?mode=skattekonto" className="underline underline-offset-[3px]">
                    {t('skattekonto_detected_link')}
                  </Link>
                </p>
              </div>
            </div>
          )}

          {/* Error display */}
          {error && (
            <div className="bg-destructive/8 p-4 rounded-lg flex gap-3">
              <ExclamationCircleIcon className="h-5 w-5 text-destructive flex-shrink-0 mt-0.5" />
              <div>
                <p className="font-medium text-destructive">{errorTitle || t('bank_upload_read_failed')}</p>
                <p className="text-sm text-muted-foreground">{error}</p>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
