'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { TrashIcon } from '@/components/icons'
import { SettingsGroup } from '@/components/settings/SettingsRows'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import type { PayCodeMap } from '@/lib/salary/pay-import/code-maps'
import type { SalaryPayType } from '@/types'

const SKIP = '__skip'

interface Loaded {
  maps: PayCodeMap[] | null
  payTypes: SalaryPayType[] | null
}

/** The saved mappings and the pay types to choose from; null for a read that failed. */
async function loadMaps(): Promise<Loaded> {
  const [mapsRes, typesRes] = await Promise.all([fetch('/api/salary/pay-code-maps'), fetch('/api/salary/pay-types')])
  return {
    maps: mapsRes.ok ? (((await mapsRes.json()).data ?? []) as PayCodeMap[]) : null,
    payTypes: typesRes.ok ? (((await typesRes.json()).data ?? []) as SalaryPayType[]) : null,
  }
}

/**
 * Koder från andra system: the pay codes each sender's files carry and the
 * pay type each means, kept by the file import the first time a code arrived
 * (lib/salary/pay-import). One row per sender and code: its pay type can be
 * changed, or "Läses inte in", or the row removed, after which the next file
 * with the code asks again. Hidden while there is none: a company without a
 * time system never sees it.
 */
export function PayCodeMapsPanel() {
  const t = useTranslations('pay_import')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const [maps, setMaps] = useState<PayCodeMap[]>([])
  const [payTypes, setPayTypes] = useState<SalaryPayType[]>([])

  const apply = useCallback((loaded: Loaded) => {
    if (loaded.maps) setMaps(loaded.maps)
    if (loaded.payTypes) setPayTypes(loaded.payTypes)
  }, [])

  useEffect(() => {
    let cancelled = false
    void loadMaps().then((loaded) => {
      if (!cancelled) apply(loaded)
    })
    return () => {
      cancelled = true
    }
  }, [apply])

  async function send(path: string, init: RequestInit) {
    const res = await fetch(path, init)
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => null)
      toast({ title: getErrorMessage(body, { statusCode: res.status, locale }), variant: 'destructive' })
    }
    apply(await loadMaps())
  }

  if (maps.length === 0) return null

  return (
    <SettingsGroup label={t('settings_heading')} help={t('settings_help')}>
      <ul className="stagger-enter text-[13px]">
        {maps.map((map) => (
          <li key={map.id} className="flex min-h-10 items-center gap-3 border-b-hairline py-2">
            <span className="min-w-0 flex-1 truncate">
              {map.source} <span className="font-mono text-xs text-muted-foreground">{map.external_code}</span>
            </span>
            <Select
              value={map.pay_type_id ?? SKIP}
              disabled={!canWrite}
              onValueChange={(value) =>
                void send(`/api/salary/pay-code-maps/${map.id}`, {
                  method: 'PATCH',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ pay_type_id: value === SKIP ? null : value }),
                })
              }
            >
              <SelectTrigger className="w-[var(--settings-control-w,18rem)]" aria-label={t('settings_choose', { source: map.source, code: map.external_code })}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {payTypes
                  .filter((p) => p.is_active || p.id === map.pay_type_id)
                  .map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.code} {p.name}
                    </SelectItem>
                  ))}
                <SelectSeparator />
                <SelectItem value={SKIP}>{t('settings_skip')}</SelectItem>
              </SelectContent>
            </Select>
            {canWrite && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('settings_remove', { source: map.source, code: map.external_code })}
                onClick={() => void send(`/api/salary/pay-code-maps/${map.id}`, { method: 'DELETE' })}
              >
                <TrashIcon className="h-4 w-4" />
              </Button>
            )}
          </li>
        ))}
      </ul>
    </SettingsGroup>
  )
}
