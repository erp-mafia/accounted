'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { SlideOverBody, SlideOverFooter } from '@/components/ui/slide-over'
import { Button } from '@/components/ui/button'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Switch } from '@/components/ui/switch'
import { ContextPicker } from '@/components/common/ContextPicker'
import { XMarkIcon } from '@/components/icons'
import {
  connectionReach,
  LIMITABLE_PERMISSIONS,
  levelsWith,
  limitAtClient,
  limitedState,
  limitedStates,
  withClientPause,
  stateChoices,
  withinGrant,
  type ConnectionLimit,
  type ConnectionLimitSet,
  type PermissionState,
} from '@/lib/byra/access-model'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { permissionMessageKey } from '@/lib/permissions/catalog'
import type { AccessConnection } from '@/lib/byra/access'

/** Saves the whole set; the page then reads itself again. Throws with the reason in the person's language. */
export function useSaveLimits(connectionId: string): { save: (set: ConnectionLimitSet) => Promise<boolean>; saving: boolean; error: string | null } {
  const router = useRouter()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = async (set: ConnectionLimitSet) => {
    setSaving(true)
    setError(null)
    try {
      const res = await fetch(`/api/byra/access/connections/${connectionId}/limits`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paused: set.paused,
          levels: set.levels,
          exceptions: set.exceptions.map(({ companyId, paused, levels }) => ({ company_id: companyId, paused, levels })),
        }),
      })
      if (!res.ok) throw await res.json().catch(() => new Error(String(res.status)))
      router.refresh()
      return true
    } catch (err) {
      setError(getErrorMessage(err))
      return false
    } finally {
      setSaving(false)
    }
  }
  return { save, saving, error }
}

/**
 * Changing what a connection may do: one set of controls, for every client or
 * for the one the picker names. A client given its own levels is an exception,
 * listed under them. A level above what the key itself gives is shown and
 * cannot be chosen: the byrå only narrows.
 */
export function ConnectionLimitsEditor({
  connection,
  clientName,
  onDone,
}: {
  connection: AccessConnection
  clientName: ReadonlyMap<string, string>
  onDone: () => void
}) {
  const t = useTranslations('byra_access')
  const tPermissions = useTranslations('permissions')
  const tCommon = useTranslations('common')
  const [set, setSet] = useState<ConnectionLimitSet>(connection.limits)
  const [place, setPlace] = useState<string>('all')
  const { save, saving, error } = useSaveLimits(connection.id)

  const here: ConnectionLimit = place === 'all' ? set : limitAtClient(set, place)
  const change = (next: ConnectionLimit) => {
    if (place === 'all') setSet({ ...set, ...next })
    else setSet({ ...set, exceptions: [...set.exceptions.filter((e) => e.companyId !== place), { companyId: place, ...next }] })
  }
  const clients = connection.companyIds.map((id) => ({ id, label: clientName.get(id) ?? '' })).sort((a, b) => a.label.localeCompare(b.label, 'sv'))

  return (
    <>
      <SlideOverBody className="space-y-6">
        <section className="space-y-2">
          <div className="flex min-h-8 items-center justify-between gap-3">
            <h3 className="text-xs font-medium text-muted-foreground">{t('edit_applies_at')}</h3>
            <ContextPicker
              items={[{ id: 'all', label: t('client_all') }, ...clients]}
              value={place}
              onChange={setPlace}
              triggerLabel={place === 'all' ? t('client_all') : (clientName.get(place) ?? '')}
              ariaLabel={t('edit_applies_at')}
            />
          </div>
          <label className="flex min-h-11 items-center justify-between gap-3 border-y-hairline text-sm">
            <span className="text-foreground">{t('edit_paused')}</span>
            <Switch
              checked={here.paused}
              // A pause for every client is lifted where it was set.
              disabled={place !== 'all' && set.paused}
              onCheckedChange={(paused) => change(place === 'all' ? { paused, levels: set.levels } : withClientPause(set, place, paused))}
            />
          </label>
          {!here.paused && (
            <ul>
              {LIMITABLE_PERMISSIONS.map((permission) => {
                const granted = connection.granted[permission]
                const label = tPermissions(`${permissionMessageKey(permission)}.label` as never)
                return (
                  <li key={permission} className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b-hairline py-1.5 text-sm">
                    <span className="text-foreground">{label}</span>
                    <SegmentedControl<PermissionState>
                      aria-label={label}
                      value={limitedState(granted, here.levels[permission])}
                      onChange={(state) => change({ paused: false, levels: levelsWith(here.levels, permission, granted, state) })}
                      options={stateChoices(permission).map((state) => ({
                        value: state,
                        label: t(`state_${state}`),
                        ...(withinGrant(granted, state) ? {} : { disabledReason: t('edit_not_granted') }),
                      }))}
                    />
                  </li>
                )
              })}
            </ul>
          )}
          <p className="text-xs text-muted-foreground">{t(place !== 'all' && set.paused ? 'edit_paused_everywhere' : 'edit_note')}</p>
        </section>

        {set.exceptions.length > 0 && (
          <section>
            <h3 className="mb-2 text-xs font-medium text-muted-foreground">{t('section_exceptions')}</h3>
            <ul className="text-sm">
              {set.exceptions.map(({ companyId, paused, levels }) => (
                <li key={companyId} className="flex min-h-9 items-center justify-between gap-3 border-b-hairline">
                  <button type="button" onClick={() => setPlace(companyId)} className="min-w-0 truncate rounded-md text-left text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70">
                    {clientName.get(companyId) ?? t('exception_elsewhere')}
                  </button>
                  <span className="ml-auto shrink-0 text-muted-foreground">
                    {paused ? t('chip_paused') : t(`may_${connectionReach(limitedStates(connection.granted, { paused: false, levels }))}`)}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t('exception_remove', { client: clientName.get(companyId) ?? '' })}
                    onClick={() => {
                      setSet({ ...set, exceptions: set.exceptions.filter((e) => e.companyId !== companyId) })
                      if (place === companyId) setPlace('all')
                    }}
                  >
                    <XMarkIcon className="h-4 w-4" />
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </SlideOverBody>
      <SlideOverFooter>
        {error && (
          <p role="alert" className="mr-auto min-w-0 text-xs text-destructive">
            {error}
          </p>
        )}
        <Button variant="ghost" onClick={onDone} disabled={saving}>
          {tCommon('cancel')}
        </Button>
        <Button loading={saving} onClick={async () => (await save(set)) && onDone()}>
          {tCommon('save')}
        </Button>
      </SlideOverFooter>
    </>
  )
}
