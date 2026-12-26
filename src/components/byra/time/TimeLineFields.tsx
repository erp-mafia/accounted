'use client'

import { useId } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Label } from '@/components/ui/label'
import { activityChoices } from '@/lib/byra/time/activities'
import type { ByraTimePageData } from '@/lib/byra/time/load'
import type { TimeLine } from '@/lib/byra/time/week'
import { TextCombobox, type TextOption } from './TextCombobox'

/** What hours are being logged on while it is chosen; null until the client field has an answer. */
export type DraftLine = TimeLine | null

/** The client field's fixed answers, beside the firm's clients. */
const INTERNAL = 'internal'
const ABSENCE = 'absence'

/** Who or what a line is for, as rows and fields name it. */
export function useLineName(): (line: Pick<TimeLine, 'kind' | 'client_name'>) => string {
  const t = useTranslations('byra_time')
  return (line) => (line.kind === 'client' ? line.client_name ?? t('client_unknown') : t(`kind_${line.kind}`))
}

interface TimeLineFieldsProps {
  line: DraftLine
  onChange: (line: TimeLine) => void
  clients: ByraTimePageData['clients']
  usedActivities: ByraTimePageData['usedActivities']
  /** The client is missing and the person has tried to go on. */
  clientMissing: boolean
  autoFocus?: boolean
}

/**
 * Client and activity, the two fields every line of hours starts from. The
 * client field takes one of the firm's clients, the name of a customer that is not
 * in Accounted, Internt or Frånvaro; the activity one used before or the
 * person's own words. Absence has none.
 */
export function TimeLineFields({ line, onChange, clients, usedActivities, clientMissing, autoFocus }: TimeLineFieldsProps) {
  const t = useTranslations('byra_time')
  const locale = useLocale()
  const id = useId()
  const nameOf = useLineName()

  const clientOptions: TextOption[] = [
    ...clients.map((client) => ({ id: client.id, label: client.name })),
    { id: INTERNAL, label: t('kind_internal') },
    { id: ABSENCE, label: t('kind_absence') },
  ]
  const kind = line?.kind ?? 'client'
  const activities = kind === 'absence' ? [] : activityChoices(kind, usedActivities[kind], locale)

  const pickClient = (option: TextOption) => {
    if (option.id === ABSENCE) return onChange({ kind: 'absence', company_id: null, client_name: null, activity: null })
    // Internal work and client work have activities of their own, so the choice follows only within its kind.
    if (option.id === INTERNAL) {
      return onChange({ kind: 'internal', company_id: null, client_name: null, activity: line?.kind === 'internal' ? line.activity : null })
    }
    onChange({ kind: 'client', company_id: option.id, client_name: option.label, activity: line?.kind === 'client' ? line.activity : null })
  }
  const setActivity = (activity: string) => line && onChange({ ...line, activity: activity.slice(0, 120) || null })

  return (
    <>
      <div className="min-w-0 space-y-2">
        <Label htmlFor={`${id}-client`}>{t('field_client')}</Label>
        <TextCombobox
          id={`${id}-client`}
          text={line ? nameOf(line) : ''}
          options={clientOptions}
          onPick={pickClient}
          onFreeText={(name) =>
            onChange({ kind: 'client', company_id: null, client_name: name.slice(0, 300), activity: line?.kind === 'client' ? line.activity : null })
          }
          freeLabel={(name) => t('client_outside', { name })}
          placeholder={t('field_client_placeholder')}
          aria-invalid={clientMissing}
          autoFocus={autoFocus}
        />
        {clientMissing && <p className="text-xs text-destructive">{t('choose_client')}</p>}
      </div>
      {kind !== 'absence' && (
        <div className="min-w-0 space-y-2">
          <Label htmlFor={`${id}-activity`}>{t('field_activity')}</Label>
          <TextCombobox
            id={`${id}-activity`}
            text={line?.activity ?? ''}
            options={activities.map((label) => ({ id: label, label }))}
            onPick={(option) => setActivity(option.label)}
            onFreeText={setActivity}
            freeLabel={(name) => t('activity_own', { name })}
            keepTyped
            placeholder={t('field_activity_placeholder')}
            disabled={!line}
          />
        </div>
      )}
    </>
  )
}
