'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import { ArrowUpTrayIcon, SpinnerIcon, SwatchIcon, TrashIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { SettingsGroup, SettingsInput, SettingsRow } from '@/components/settings/SettingsRows'
import { SettingsLoadingSkeleton } from '@/components/settings/SettingsLoadingSkeleton'
import { getErrorMessage as getUserErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { brandingUploadMaxMb, LOGO_UPLOAD_MAX_MB } from '@/lib/invoices/branding-constants'
import SignupAccessManager from '@/components/settings/byra/SignupAccessManager'

const ALLOWED_TYPES = ['image/png', 'image/jpeg', 'image/webp']

interface ByraBrand {
  hasBrand: boolean
  domain: string | null
  appName: string | null
  logoUrl: string | null
  canEdit: boolean
}

/** RowFailure keys of the two rows that save. */
const LOGO_ROW = 'logo'
const NAME_ROW = 'app-name'

/**
 * Byrå settings: Varumärke och inloggning (WL-17). Byråer edit the logo and
 * the app name themselves; domain and colors render read-only (ops-managed,
 * the white-glove decision). Upload interaction mirrors the company invoice
 * logo (components/settings/LogoUpload.tsx) against the byrå brand route.
 * The logo saves on upload; the app name has an inline save that appears
 * when the field is dirty (SettingsFormWrapper is wired to /api/settings,
 * so this single team-scoped field saves itself). Under the brand,
 * Registrering: who may create an account on the byrå's domain
 * (SignupAccessManager), shown once the byrå has a domain. Each group keeps
 * its own route's gate: any byrå member may look, owners and admins change.
 */
export function BrandSettingsContent() {
  const t = useTranslations('settings_brand')
  const errorLocale = useLocale() as ErrorLocale
  const [brand, setBrand] = useState<ByraBrand | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  // The server's answer that this user has no brand to manage here (403/404):
  // said as it is, with nothing to retry.
  const [refusal, setRefusal] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [isUploading, setIsUploading] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  // A failed logo or name change says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [isDragging, setIsDragging] = useState(false)
  const [appNameDraft, setAppNameDraft] = useState('')
  const [isSavingName, setIsSavingName] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let cancelled = false
    setLoadFailed(false)
    fetch('/api/byra/brand')
      .then(async (res) => {
        if (res.status === 403 || res.status === 404) {
          const body = await res.json().catch(() => null)
          if (!cancelled) setRefusal(getUserErrorMessage(body, { locale: errorLocale, fallback: t('load_failed') }))
          return
        }
        if (!res.ok) throw new Error()
        const body = (await res.json()) as { data: ByraBrand }
        if (!cancelled) {
          setBrand(body.data)
          setAppNameDraft(body.data.appName ?? '')
        }
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [errorLocale, t, loadAttempt])

  const appNameDirty =
    !!brand?.hasBrand &&
    brand.canEdit &&
    appNameDraft.trim().length > 0 &&
    appNameDraft.trim() !== brand.appName

  async function handleSaveAppName() {
    clearRowFailure()
    if (!appNameDirty || isSavingName) return
    setIsSavingName(true)
    try {
      const response = await fetch('/api/byra/brand', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appName: appNameDraft.trim() }),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(getUserErrorMessage(result, { locale: errorLocale, fallback: t('app_name_save_failed') }))
      }
      setBrand((prev) => (prev ? { ...prev, appName: result.data.app_name } : prev))
      setAppNameDraft(result.data.app_name)
    } catch (error) {
      failRow(NAME_ROW, error instanceof Error ? `${t('app_name_save_failed')}: ${getUserErrorMessage(error)}` : t('app_name_save_failed'))
    }
    setIsSavingName(false)
  }

  function validateAndUpload(file: File) {
    clearRowFailure()
    if (!ALLOWED_TYPES.includes(file.type)) {
      failRow(LOGO_ROW, t('logo_disallowed_type'))
      return
    }
    const maxMb = brandingUploadMaxMb(LOGO_UPLOAD_MAX_MB)
    if (file.size > maxMb * 1024 * 1024) {
      failRow(LOGO_ROW, t('logo_too_large', { max: maxMb }))
      return
    }
    void handleUpload(file)
  }

  async function handleUpload(file: File) {
    setIsUploading(true)
    const formData = new FormData()
    formData.append('file', file)
    try {
      const response = await fetch('/api/byra/brand/logo', { method: 'POST', body: formData })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(getUserErrorMessage(result, { locale: errorLocale, fallback: t('logo_upload_failed') }))
      }
      setBrand((prev) => (prev ? { ...prev, logoUrl: result.data.logo_url } : prev))
    } catch (error) {
      failRow(LOGO_ROW, error instanceof Error ? `${t('logo_upload_failed')}: ${getUserErrorMessage(error)}` : t('logo_upload_failed'))
    }
    setIsUploading(false)
  }

  async function handleDelete() {
    clearRowFailure()
    setIsDeleting(true)
    try {
      const response = await fetch('/api/byra/brand/logo', { method: 'DELETE' })
      if (!response.ok) throw new Error()
      setBrand((prev) => (prev ? { ...prev, logoUrl: null } : prev))
      if (inputRef.current) inputRef.current.value = ''
    } catch {
      failRow(LOGO_ROW, t('logo_delete_failed'))
    }
    setIsDeleting(false)
  }

  function handleDrop(e: React.DragEvent<HTMLButtonElement>) {
    e.preventDefault()
    setIsDragging(false)
    const file = e.dataTransfer.files?.[0]
    if (file) validateAndUpload(file)
  }

  function handleDragOver(e: React.DragEvent<HTMLButtonElement>) {
    e.preventDefault()
    setIsDragging(true)
  }

  function handleDragLeave(e: React.DragEvent<HTMLButtonElement>) {
    e.preventDefault()
    setIsDragging(false)
  }

  if (refusal) {
    return <EmptyState title={refusal} />
  }
  if (loadFailed) {
    return <LoadError onRetry={() => setLoadAttempt((n) => n + 1)} />
  }
  if (!brand) {
    return <SettingsLoadingSkeleton />
  }
  if (!brand.hasBrand) {
    return (
      <EmptyState
        icon={SwatchIcon}
        title={t('empty_title')}
        description={t('empty_description')}
      />
    )
  }

  return (
    <>
    <SettingsGroup label={t('group_brand')}>
      <SettingsRow label={t('logo_label')} help={t('logo_help')}>
        {brand.logoUrl ? (
          <>
            <span className="inline-flex rounded-lg p-2 bg-control shadow-raised">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={brand.logoUrl}
                alt={t('logo_alt')}
                className="max-h-10 max-w-32 object-contain"
              />
            </span>
            {brand.canEdit && (
              <>
                <Button
                  variant="ghost"
                  onClick={() => inputRef.current?.click()}
                  loading={isUploading}
                  className="text-muted-foreground hover:text-foreground"
                >
                  {t('logo_change')}
                </Button>
                <Button
                  variant="ghost"
                  onClick={handleDelete}
                  loading={isDeleting}
                  className="text-muted-foreground hover:text-destructive"
                >
                  {!isDeleting && <TrashIcon className="h-3.5 w-3.5" />}
                  {t('logo_remove')}
                </Button>
              </>
            )}
          </>
        ) : brand.canEdit ? (
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            onDrop={handleDrop}
            onDragOver={handleDragOver}
            onDragEnter={handleDragOver}
            onDragLeave={handleDragLeave}
            disabled={isUploading}
            className={`inline-flex min-h-10 items-center gap-2 rounded-lg border border-dashed px-4 py-2 text-sm text-muted-foreground transition-colors duration-150 disabled:opacity-50 ${
              isDragging ? 'border-foreground bg-muted/40' : 'border-border hover:bg-secondary/60'
            }`}
          >
            {isUploading ? (
              <SpinnerIcon className="h-4 w-4 animate-spin" />
            ) : (
              <ArrowUpTrayIcon className="h-4 w-4 text-muted-foreground" />
            )}
            {isUploading ? t('logo_uploading') : t('logo_pick_or_drop')}
          </button>
        ) : (
          <span className="text-sm text-muted-foreground">{t('logo_none')}</span>
        )}
        <RowFailure className="basis-full">{failureFor(LOGO_ROW)}</RowFailure>
      </SettingsRow>

      <SettingsRow label={t('domain_label')} help={t('domain_help')}>
        <span className="text-sm tabular-nums">{brand.domain}</span>
      </SettingsRow>

      <SettingsRow label={t('app_name_label')} help={t('app_name_help')} htmlFor="byra-app-name">
        {brand.canEdit ? (
          <>
            <SettingsInput
              id="byra-app-name"
              value={appNameDraft}
              maxLength={60}
              onChange={(e) => setAppNameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleSaveAppName()
                }
              }}
            />
            {appNameDirty && (
              <Button onClick={handleSaveAppName} loading={isSavingName}>
                {t('app_name_save')}
              </Button>
            )}
          </>
        ) : (
          <span className="text-sm">{brand.appName}</span>
        )}
        <RowFailure className="basis-full">{failureFor(NAME_ROW)}</RowFailure>
      </SettingsRow>

      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (file) validateAndUpload(file)
        }}
      />
    </SettingsGroup>
    <SettingsGroup label={t('group_signup')}>
      <SignupAccessManager />
    </SettingsGroup>
    </>
  )
}
