'use client'

import { Fragment, useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { PlusIcon, XMarkIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { SettingsRow, SettingsRowNote } from '@/components/settings/SettingsRows'
import { formatDate } from '@/lib/utils'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

interface AllowlistEntry {
  id: string
  email: string
  note: string | null
  created_at: string
}

interface AccessData {
  brand: { domain: string; appName: string; signupMode: 'open' | 'invite_only' }
  role: 'owner' | 'admin' | 'member'
  entries: AllowlistEntry[]
}

/** RowFailure keys of the mode switch and the add form (an entry row is keyed by its id). */
const MODE_ROW = 'mode'
const ADD_ROW = 'add'

/**
 * Invite-only signup management (2026-08-27): the mode switch and the email
 * allowlist for the byrå's brand domain. Company invites bypass the list, so
 * this list only governs who can create an account cold on the domain. A
 * group of the byrå's Varumärke och inloggning settings page. Any byrå team
 * member may look; owners and admins may change the mode and the list, as
 * the route answers (`role`) and as the API and RLS enforce.
 */
export default function SignupAccessManager() {
  const t = useTranslations('clients')
  const locale = useLocale() as ErrorLocale
  const [data, setData] = useState<AccessData | null>(null)
  const [loadError, setLoadError] = useState<'no_brand' | 'failed' | null>(null)
  const [savingMode, setSavingMode] = useState(false)
  const [adding, setAdding] = useState(false)
  const [removingId, setRemovingId] = useState<string | null>(null)
  // A row action that failed says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [email, setEmail] = useState('')
  const [note, setNote] = useState('')

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/clients/signup-access', { cache: 'no-store' })
      if (res.status === 404) {
        setLoadError('no_brand')
        return
      }
      if (!res.ok) {
        setLoadError('failed')
        return
      }
      const json = (await res.json()) as { data: AccessData }
      setData(json.data)
      setLoadError(null)
    } catch {
      setLoadError('failed')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const toggleMode = async (inviteOnly: boolean) => {
    if (!data) return
    clearRowFailure()
    setSavingMode(true)
    const previous = data.brand.signupMode
    setData({
      ...data,
      brand: { ...data.brand, signupMode: inviteOnly ? 'invite_only' : 'open' },
    })
    const revert = (title: string) => {
      setData((current) =>
        current
          ? { ...current, brand: { ...current.brand, signupMode: previous } }
          : current,
      )
      failRow(MODE_ROW, title)
    }
    try {
      const res = await fetch('/api/clients/signup-access', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signup_mode: inviteOnly ? 'invite_only' : 'open' }),
      })
      if (!res.ok) {
        // The server's sentence when it refused (not allowed, no domain), else ours.
        const body = await res.json().catch(() => ({}))
        revert(getErrorMessage(body, { locale, statusCode: res.status, fallback: t('access_save_failed') }))
      }
    } catch {
      revert(t('access_save_failed'))
    } finally {
      setSavingMode(false)
    }
  }

  const addEntry = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!email.trim() || !data) return
    clearRowFailure()
    setAdding(true)
    try {
      const res = await fetch('/api/clients/signup-access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim(),
          note: note.trim() || undefined,
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        failRow(
          ADD_ROW,
          res.status === 409
            ? t('access_duplicate')
            : getErrorMessage(json, { locale, statusCode: res.status, fallback: t('access_save_failed') }),
        )
        return
      }
      // Functional update: a concurrent mode toggle or remove must not be
      // clobbered by the `data` snapshot captured when this request started.
      setData((current) =>
        current
          ? { ...current, entries: [json.data as AllowlistEntry, ...current.entries] }
          : current,
      )
      setEmail('')
      setNote('')
    } catch {
      failRow(ADD_ROW, t('access_save_failed'))
    } finally {
      setAdding(false)
    }
  }

  const removeEntry = async (id: string) => {
    if (!data) return
    clearRowFailure()
    setRemovingId(id)
    try {
      const res = await fetch('/api/clients/signup-access', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        failRow(id, getErrorMessage(body, { locale, statusCode: res.status, fallback: t('access_save_failed') }))
        return
      }
      // Functional update: see addEntry. Avoids clobbering a concurrent
      // mode toggle or add with a stale snapshot.
      setData((current) =>
        current
          ? { ...current, entries: current.entries.filter((entry) => entry.id !== id) }
          : current,
      )
    } catch {
      failRow(id, t('access_save_failed'))
    } finally {
      setRemovingId(null)
    }
  }

  if (loadError === 'no_brand') {
    // The domain is set up with the byrå (brands rows are ops-managed): say
    // what it is for and that support is the way to one.
    return <EmptyState title={t('access_no_brand')} description={t('access_no_brand_description')} supportHint />
  }
  if (loadError === 'failed') {
    return (
      <LoadError
        title={t('access_load_failed')}
        onRetry={() => {
          setLoadError(null)
          void load()
        }}
      />
    )
  }
  if (!data) {
    return (
      <LateReveal className="space-y-4">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-2/3" />
        <Skeleton className="h-24 w-full" />
      </LateReveal>
    )
  }

  const inviteOnly = data.brand.signupMode === 'invite_only'
  const canEdit = data.role === 'owner' || data.role === 'admin'

  return (
    <div className="space-y-8">
      {/* A settings row like every toggle: the hint behind its "?". */}
      <SettingsRow label={t('access_mode_label', { domain: data.brand.domain })} help={t('access_mode_hint')}>
        {!canEdit && <SettingsRowNote fill>{t('access_readonly_hint')}</SettingsRowNote>}
        <Switch
          checked={inviteOnly}
          disabled={!canEdit || savingMode}
          onCheckedChange={(checked) => void toggleMode(checked)}
          aria-label={t('access_mode_label', { domain: data.brand.domain })}
        />
        <RowFailure className="basis-full">{failureFor(MODE_ROW)}</RowFailure>
      </SettingsRow>

      <section className="space-y-4">
        <h2 className="text-xs font-medium text-muted-foreground">
          {t('access_list_heading')}
        </h2>

        {canEdit && (
          <form onSubmit={addEntry} className="flex flex-wrap items-end gap-3">
            <div className="space-y-2">
              <Label htmlFor="allowlist-email">{t('access_col_email')}</Label>
              <Input
                id="allowlist-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={t('access_add_placeholder')}
                required
                disabled={adding}
                className="w-64"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="allowlist-note">{t('access_col_note')}</Label>
              <Input
                id="allowlist-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={t('access_add_note_placeholder')}
                disabled={adding}
                className="w-56"
              />
            </div>
            <Button type="submit" disabled={!email.trim()} loading={adding}>
              {!adding && <PlusIcon className="h-4 w-4" />}
              {t('access_add')}
            </Button>
            <RowFailure className="basis-full">{failureFor(ADD_ROW)}</RowFailure>
          </form>
        )}

        {data.entries.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('access_empty')}</p>
        ) : (
          <table className="-mx-2 w-[calc(100%+1rem)] border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={TH_CLASS}>{t('access_col_email')}</th>
                <th className={TH_CLASS}>{t('access_col_note')}</th>
                <th className={TH_CLASS}>{t('access_col_added')}</th>
                {canEdit && <th className={TH_CLASS} aria-hidden />}
              </tr>
            </thead>
            <tbody>
              {data.entries.map((entry) => (
                <Fragment key={entry.id}>
                <tr className="hover:bg-secondary/35">
                  <td className={TD_CLASS}>{entry.email}</td>
                  <td className={`${TD_CLASS} text-muted-foreground`}>
                    {entry.note || ''}
                  </td>
                  <td className={`${TD_CLASS} tabular-nums text-muted-foreground`}>
                    {formatDate(entry.created_at)}
                  </td>
                  {canEdit && (
                    <td className={`${TD_CLASS} text-right`}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={t('access_remove')}
                        loading={removingId === entry.id}
                        onClick={() => void removeEntry(entry.id)}
                      >
                        {removingId !== entry.id && <XMarkIcon className="h-4 w-4" />}
                      </Button>
                    </td>
                  )}
                </tr>
                {failureFor(entry.id) && (
                  <tr>
                    <td colSpan={canEdit ? 4 : 3} className="px-2 pb-2">
                      <RowFailure>{failureFor(entry.id)}</RowFailure>
                    </td>
                  </tr>
                )}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}
