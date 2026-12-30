'use client'

import { useState } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { FileDropzone } from '@/components/ui/file-dropzone'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { ArrowUpTrayIcon, SpinnerIcon, TrashIcon } from '@/components/icons'
import {
  SettingsGroup,
  SettingsRow,
} from '@/components/settings/SettingsRows'
import { getErrorMessage as getUserErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { brandingUploadMaxMb, LOGO_UPLOAD_MAX_MB } from '@/lib/invoices/branding-constants'

const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const LOGO_ACCEPT = LOGO_TYPES.join(',')

interface LogoUploadProps {
  logoUrl: string | null
  onUpdate: (logoUrl: string | null) => void
}

export function LogoUpload({ logoUrl, onUpdate }: LogoUploadProps) {
  const t = useTranslations('settings_company')
  const errorLocale = useLocale() as ErrorLocale
  const { canWrite, lockedTitle } = useViewerLock()
  const [isUploading, setIsUploading] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  // A logo that could not be used, uploaded or removed says so under the row (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)
  const [preview, setPreview] = useState<string | null>(logoUrl)
  const maxMb = brandingUploadMaxMb(LOGO_UPLOAD_MAX_MB)


  function validateAndUpload(file: File) {
    setFailure(null)
    if (!LOGO_TYPES.includes(file.type)) {
      setFailure(`${t('logo_disallowed_type_title')}: ${t('logo_disallowed_type_description')}`)
      return
    }
    if (file.size > maxMb * 1024 * 1024) {
      setFailure(t('logo_too_large', { max: maxMb }))
      return
    }
    handleUpload(file)
  }

  async function handleUpload(file: File) {
    setIsUploading(true)

    const formData = new FormData()
    formData.append('file', file)

    try {
      const response = await fetch('/api/settings/logo', {
        method: 'POST',
        body: formData,
      })

      const result = await response.json()

      if (!response.ok) {
        throw new Error(getUserErrorMessage(result, { locale: errorLocale, fallback: t('logo_upload_failed_default') }))
      }

      setPreview(result.data.logo_url)
      onUpdate(result.data.logo_url)
    } catch (error) {
      setFailure(`${t('logo_upload_failed_title')}: ${error instanceof Error ? getUserErrorMessage(error) : t('logo_try_again')}`)
    }

    setIsUploading(false)
  }

  async function handleDelete() {
    setFailure(null)
    setIsDeleting(true)

    try {
      const response = await fetch('/api/settings/logo', { method: 'DELETE' })
      if (!response.ok) {
        const result = await response.json().catch(() => null)
        throw new Error(getUserErrorMessage(result, { locale: errorLocale, fallback: t('logo_delete_failed') }))
      }

      setPreview(null)
      onUpdate(null)
    } catch (error) {
      setFailure(error instanceof Error ? `${t('logo_delete_failed')}: ${getUserErrorMessage(error)}` : t('logo_delete_failed'))
    }

    setIsDeleting(false)
  }

  return (
    <SettingsGroup>
      <SettingsRow label={t('logo_heading')} help={t('logo_help', { max: maxMb })}>
        {preview ? (
          <>
            {/* The logo itself is the change control: click it, or drop a new one on it. */}
            <FileDropzone
              onFile={validateAndUpload}
              accept={LOGO_ACCEPT}
              disabled={!canWrite || isUploading}
              label={t('logo_change')}
              className="inline-flex items-center gap-2 border p-2 text-sm text-muted-foreground"
            >
              <span className="inline-flex rounded-sm bg-muted/30">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={preview}
                  alt={t('logo_alt')}
                  className="max-h-10 max-w-32 object-contain"
                />
              </span>
              {isUploading ? <SpinnerIcon className="h-4 w-4 animate-spin" /> : <span className="px-1">{t('logo_change')}</span>}
            </FileDropzone>
            <Button
              variant="ghost"
              onClick={handleDelete}
              loading={isDeleting}
              disabled={!canWrite}
              title={lockedTitle}
              className="text-muted-foreground hover:text-destructive"
            >
              {!isDeleting && <TrashIcon className="h-3.5 w-3.5" />}
              {t('logo_remove')}
            </Button>
          </>
        ) : (
          <FileDropzone
            onFile={validateAndUpload}
            accept={LOGO_ACCEPT}
            disabled={!canWrite || isUploading}
            label={t('logo_pick_or_drop')}
            className="inline-flex min-h-10 items-center gap-2 border px-4 py-2 text-sm text-muted-foreground"
          >
            {isUploading ? (
              <SpinnerIcon className="h-4 w-4 animate-spin" />
            ) : (
              <ArrowUpTrayIcon className="h-4 w-4 text-muted-foreground" />
            )}
            {isUploading ? t('logo_uploading') : t('logo_pick_or_drop')}
          </FileDropzone>
        )}
        <RowFailure className="basis-full">{failure}</RowFailure>
      </SettingsRow>
    </SettingsGroup>
  )
}
