'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  holdEscapeWhileUnsaved,
  useDialogFailure,
  useEditedSinceOpen,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { formatHours, parseHoursInput } from '@/lib/byra/time/hours'
import type { ByraTimePageData } from '@/lib/byra/time/load'
import type { TimeEntryRow } from '@/lib/byra/time/write'
import { TimeLineFields, type DraftLine } from './TimeLineFields'
import type { TimeEntryBody, TimeRegister } from './use-time-register'
import type { WorkedDraft } from './WorkWithoutTime'

/** The lengths most entries have, one press away. */
const QUICK_HOURS = [0.25, 0.5, 1, 1.5, 2]

interface TimeEntryDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Which open of the dialog this is: the host counts them. */
  session: number
  /** Change this entry; without it the dialog adds one on `date`. */
  entry?: TimeEntryRow
  /** What a new entry starts with, and the hours typed so far. */
  start?: { draft: WorkedDraft; hours: string }
  date: string
  clients: ByraTimePageData['clients']
  usedActivities: ByraTimePageData['usedActivities']
  register: Pick<TimeRegister, 'create' | 'update'>
  /** After a save, with the open it was made in: the host closes that open only. */
  onSaved: (message: string, session: number) => void
}

/** Logga tid / Ändra tid: a centered modal (design rule 13). */
export function TimeEntryDialog(props: TimeEntryDialogProps) {
  const t = useTranslations('byra_time')
  const { edited, editProps } = useEditedSinceOpen()
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent size="form" onEscapeKeyDown={(e) => holdEscapeWhileUnsaved(e, edited())} onPointerDownOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{props.entry ? t('dialog_edit_title') : t('log_time')}</DialogTitle>
        </DialogHeader>
        {/* A form per open: a reopen during the closing animation starts from its own entry. */}
        <div key={props.session} className="contents" {...editProps}>
          <TimeEntryForm {...props} />
        </div>
      </DialogContent>
    </Dialog>
  )
}

function TimeEntryForm({ entry, start, date: defaultDate, clients, usedActivities, register, session, onOpenChange, onSaved }: TimeEntryDialogProps) {
  const t = useTranslations('byra_time')
  const locale = useLocale()
  const [line, setLine] = useState<DraftLine>(
    entry ? { kind: entry.kind, company_id: entry.company_id, client_name: entry.client_name, activity: entry.activity } : (start?.draft ?? null),
  )
  const [hoursText, setHoursText] = useState(entry ? formatHours(entry.hours, locale) : (start?.hours ?? ''))
  const [date, setDate] = useState(entry?.worked_on ?? start?.draft.date ?? defaultDate)
  const [note, setNote] = useState(entry?.note ?? '')
  const [billed, setBilled] = useState(entry?.kind === 'client' ? entry.billable_hours > 0 : true)
  // Hours to bill follow the hours worked until the person writes another number.
  const [billableText, setBillableText] = useState<string | null>(
    entry && entry.billable_hours > 0 && entry.billable_hours !== entry.hours ? formatHours(entry.billable_hours, locale) : null,
  )
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useDialogFailure()
  const [showErrors, setShowErrors] = useState(false)

  const hours = parseHoursInput(hoursText)
  const isClient = (line?.kind ?? 'client') === 'client'
  const billable = !isClient || !billed ? 0 : billableText === null ? hours : parseHoursInput(billableText)

  async function save() {
    setFailure(null)
    if (!line || hours === null || billable === null || !date) {
      setShowErrors(true)
      return
    }
    setSaving(true)
    const body: TimeEntryBody = { ...line, date, hours, note: note.trim() || null, ...(isClient ? { billable_hours: billable } : {}) }
    const refused = await (entry ? register.update(entry.id, body) : register.create(body))
    setSaving(false)
    if (refused) setFailure(refused)
    else onSaved(entry ? t('saved_toast') : t('logged_toast', { hours: formatHours(hours, locale) }), session)
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <TimeLineFields line={line} onChange={setLine} clients={clients} usedActivities={usedActivities} clientMissing={showErrors && !line} autoFocus={!entry} />

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="time-hours">{t('field_hours')}</Label>
          <Input
            id="time-hours"
            value={hoursText}
            inputMode="decimal"
            autoComplete="off"
            className="tabular-nums"
            placeholder={t('field_hours_placeholder')}
            aria-invalid={showErrors && hours === null}
            onChange={(e) => setHoursText(e.target.value)}
          />
          {showErrors && hours === null && <p className="text-xs text-destructive">{t('bad_hours')}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="time-date">{t('field_date')}</Label>
          <Input id="time-date" type="date" value={date} aria-invalid={showErrors && !date} onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-1.5 sm:col-span-2" role="group" aria-label={t('quick_hours')}>
          {QUICK_HOURS.map((quick) => (
            <Button key={quick} type="button" size="toolbar" variant="outline" className={cn(hours === quick && 'bg-secondary')} aria-pressed={hours === quick} onClick={() => setHoursText(formatHours(quick, locale))}>
              {t('hours_short', { hours: formatHours(quick, locale) })}
            </Button>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="time-note">{t('field_note')}</Label>
        <Textarea id="time-note" value={note} maxLength={1000} rows={2} onChange={(e) => setNote(e.target.value)} />
        {line?.kind === 'absence' && <p className="text-xs text-muted-foreground">{t('absence_hint')}</p>}
      </div>

      {isClient && (
        <div className="flex min-h-10 flex-wrap items-center justify-between gap-3">
          <Label htmlFor="time-billed" className="flex items-center gap-3">
            <Switch id="time-billed" checked={billed} onCheckedChange={setBilled} />
            {t('field_billed')}
          </Label>
          {billed && (
            <div className="flex items-center gap-2">
              <Label htmlFor="time-billable" className="text-muted-foreground">
                {t('field_billable')}
              </Label>
              <Input
                id="time-billable"
                value={billableText ?? hoursText}
                inputMode="decimal"
                autoComplete="off"
                className="w-20 text-right tabular-nums"
                aria-invalid={showErrors && billable === null}
                onChange={(e) => setBillableText(e.target.value)}
              />
            </div>
          )}
        </div>
      )}

      <DialogFooter>
        {failure && <DialogFailure>{failure}</DialogFailure>}
        <Button type="button" variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
          {t('cancel')}
        </Button>
        <Button type="submit" loading={saving}>
          {entry ? t('save') : t('log_time')}
        </Button>
      </DialogFooter>
    </form>
  )
}
