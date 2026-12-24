'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { ByraTimePageData } from '@/lib/byra/time/load'
import type { TimeLine } from '@/lib/byra/time/week'
import type { TimeEntryRow } from '@/lib/byra/time/write'

/** What the page sends for hours: a client by id, a customer outside Accounted by name. */
export interface TimeEntryBody extends TimeLine {
  date: string
  hours: number
  billable_hours?: number
  note?: string | null
}

const wireLine = (line: TimeLine) => ({
  kind: line.kind,
  company_id: line.company_id,
  client_name: line.company_id ? null : line.client_name,
  activity: line.activity,
})

/**
 * The week's hours on the page and the calls that change them. A saved change
 * is laid over what the server read, and the next read, which every save asks
 * for, takes over once nothing is being saved. Every write answers null when
 * it is saved, or why it was not.
 */
export function useTimeRegister(data: ByraTimePageData) {
  const t = useTranslations('byra_time')
  const locale = useLocale()
  const router = useRouter()
  const [onPage, setOnPage] = useState<TimeEntryRow[] | null>(null)
  const [saving, setSaving] = useState(0)
  const [readOf, setReadOf] = useState(data)
  if (readOf !== data) {
    setReadOf(data)
    if (saving === 0) setOnPage(null)
  }

  async function send<T>(url: string, method: string, body: unknown, apply: (rows: TimeEntryRow[], answer: T) => TimeEntryRow[]): Promise<string | null> {
    // From here until it is saved, the page holds its own rows.
    setOnPage((rows) => rows ?? data.entries)
    setSaving((count) => count + 1)
    try {
      const response = await fetch(url, {
        method,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      })
      const json = (await response.json().catch(() => null)) as { data?: T } | null
      if (!response.ok || !json?.data) {
        // A conflict is most often a week someone else locked since this page was read: show it as it is now.
        if (response.status === 409) router.refresh()
        return getErrorMessage(json, { locale: locale as ErrorLocale, fallback: t('error_save') })
      }
      const answer = json.data
      setOnPage((rows) => apply(rows ?? data.entries, answer))
      router.refresh()
      return null
    } catch {
      // No answer at all (offline, or the page is closing): the reason goes back to the field, which keeps what was typed.
      return t('error_save')
    } finally {
      setSaving((count) => count - 1)
    }
  }

  return {
    entries: onPage ?? data.entries,
    saving: saving > 0,
    create: ({ date, hours, billable_hours, note, ...line }: TimeEntryBody) =>
      send<{ entries: TimeEntryRow[] }>('/api/byra/time/entries', 'POST', { ...wireLine(line), date, hours, billable_hours, note }, (rows, answer) => [
        ...rows,
        ...answer.entries,
      ]),
    update: (id: string, change: Partial<TimeEntryBody>) => {
      const { kind, company_id, client_name, activity, ...rest } = change
      const line = kind ? wireLine({ kind, company_id: company_id ?? null, client_name: client_name ?? null, activity: activity ?? null }) : {}
      return send<{ entry: TimeEntryRow }>(`/api/byra/time/entries/${id}`, 'PATCH', { ...line, ...rest }, (rows, answer) =>
        rows.map((row) => (row.id === id ? answer.entry : row)),
      )
    },
    remove: (id: string) => send<{ id: string }>(`/api/byra/time/entries/${id}`, 'DELETE', undefined, (rows) => rows.filter((row) => row.id !== id)),
    lockWeek: (locked: boolean, userId?: string) =>
      send<{ locked_at: string | null }>(`/api/byra/time/weeks/${data.weekStart}`, 'PUT', { locked, user_id: userId }, (rows) => rows),
  }
}

export type TimeRegister = ReturnType<typeof useTimeRegister>
