'use client'

import { useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  holdEscapeWhileUnsaved,
  useEditedSinceOpen,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/components/ui/use-toast'
import { cn } from '@/lib/utils'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { isoWeekday } from '@/lib/forecast/calendar'
import { SCHEDULE_FIELDS, quarterlyMonths, sameSchedule, scheduleFor, type TaskCadence } from '@/lib/byra/tasks/schedule'
import { capitalize, monthName, weekdayName } from '@/lib/byra/tasks/format'
import type { ByraTaskClient, ByraTaskMember, ByraTaskRuleView } from '@/lib/byra/tasks/load'

interface TaskRuleDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Edit this rule; without it the dialog creates rules. */
  rule?: ByraTaskRuleView
  clients: ByraTaskClient[]
  members: ByraTaskMember[]
  currentUserId: string
  /** Which open of the dialog this is: the host counts them. */
  session: number
  /**
   * After a save: the toast to show, and the open the save was made in. The
   * host closes the dialog only while that open is the current one, and
   * refreshes the page.
   */
  onSaved: (message: string, session: number) => void
}

/** Ny återkommande uppgift / Ändra uppgiften: a centered modal (design rule 13). */
export function TaskRuleDialog(props: TaskRuleDialogProps) {
  const t = useTranslations('byra_tasks')
  const { edited, editProps } = useEditedSinceOpen()
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {/* A half-filled task survives a stray Escape or a click beside the dialog; the X and Avbryt close it. */}
      <DialogContent
        size="form"
        onEscapeKeyDown={(e) => holdEscapeWhileUnsaved(e, edited())}
        onPointerDownOutside={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{props.rule ? t('dialog_edit_title') : t('dialog_create_title')}</DialogTitle>
        </DialogHeader>
        {/* A form per open, keyed by the session: a reopen during the closing animation starts from its own rule, untouched. */}
        <div key={props.session} className="contents" {...editProps}>
          <TaskRuleForm {...props} />
        </div>
      </DialogContent>
    </Dialog>
  )
}

function TaskRuleForm({
  rule,
  clients,
  members,
  currentUserId,
  session,
  onOpenChange,
  onSaved,
}: TaskRuleDialogProps) {
  const t = useTranslations('byra_tasks')
  const locale = useLocale()
  const { toast } = useToast()
  const today = todayIsoStockholm()

  // A rule whose owner left the client or the team asks for a new one rather than taking the editor.
  const defaultOwner = rule
    ? rule.ownerId ?? ''
    : members.some((m) => m.userId === currentUserId)
      ? currentUserId
      : members[0]?.userId ?? ''
  const [title, setTitle] = useState(rule?.title ?? '')
  const [cadence, setCadence] = useState<TaskCadence>(rule?.cadence ?? 'weekly')
  // A new weekly task starts on today's weekday, or on Monday when it is set up at the weekend.
  const [weekday, setWeekday] = useState<number>(rule?.weekday ?? (isoWeekday(today) <= 5 ? isoWeekday(today) : 1))
  const [monthDay, setMonthDay] = useState<number>(rule?.month_day ?? Number(today.slice(8, 10)))
  const [month, setMonth] = useState<number>(rule?.month ?? Number(today.slice(5, 7)))
  const [owner, setOwner] = useState<string>(defaultOwner)
  const [note, setNote] = useState(rule?.note ?? '')
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const [showErrors, setShowErrors] = useState(false)

  const ownerReach = useMemo(
    () => new Set(members.find((m) => m.userId === owner)?.companyIds ?? []),
    [members, owner],
  )
  // On an existing rule, only the members who reach its client can own it.
  const ownerOptions = rule ? members.filter((m) => m.companyIds.includes(rule.company_id)) : members
  const shownClients = useMemo(() => {
    const q = query.trim().toLocaleLowerCase('sv')
    return q ? clients.filter((c) => c.name.toLocaleLowerCase('sv').includes(q)) : clients
  }, [clients, query])
  const chosenInReach = [...chosen].filter((id) => ownerReach.has(id))
  const outOfReachChosen = chosen.size - chosenInReach.length

  const schedule = scheduleFor(cadence, { weekday, month_day: monthDay, month })
  const inMonths = SCHEDULE_FIELDS[cadence].includes('month')
  const rescheduled = rule ? !sameSchedule(schedule, rule) : false
  const titleMissing = title.trim() === ''
  const clientsMissing = !rule && chosenInReach.length === 0
  const ownerMissing = !owner || (rule ? !ownerOptions.some((m) => m.userId === owner) : false)

  const nameOf = (member: ByraTaskMember) =>
    member.userId === currentUserId ? t('owner_you', { name: member.name }) : member.name

  const toggleClient = (id: string, on: boolean) => {
    setChosen((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }

  async function save() {
    const startedIn = session
    if (titleMissing || clientsMissing || ownerMissing) {
      setShowErrors(true)
      return
    }
    setSaving(true)
    try {
      const body = rule
        ? {
            ...(title.trim() !== rule.title ? { title } : {}),
            ...(note.trim() !== (rule.note ?? '') ? { note } : {}),
            ...(owner !== rule.assignee_user_id ? { assignee_user_id: owner } : {}),
            ...(rescheduled ? schedule : {}),
          }
        : { company_ids: chosenInReach, title, note, assignee_user_id: owner, ...schedule }
      if (rule && Object.keys(body).length === 0) {
        onOpenChange(false)
        return
      }
      const response = await fetch(rule ? `/api/byra/tasks/rules/${rule.id}` : '/api/byra/tasks/rules', {
        method: rule ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = await response.json().catch(() => null)
      if (!response.ok) {
        toast({
          title: getErrorMessage(json, { locale: locale as ErrorLocale, fallback: t('error_toast') }),
          variant: 'destructive',
        })
        return
      }
      onSaved(rule ? t('saved_toast') : t('created_toast', { count: chosenInReach.length }), startedIn)
    } catch {
      toast({ title: t('error_toast'), variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <div className="space-y-2">
        <Label htmlFor="task-title">{t('field_title')}</Label>
        <Input
          id="task-title"
          value={title}
          maxLength={200}
          placeholder={t('field_title_placeholder')}
          aria-invalid={showErrors && titleMissing}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className={cn('space-y-2', inMonths && 'sm:col-span-2')}>
          <Label htmlFor="task-cadence">{t('field_cadence')}</Label>
          <Select value={cadence} onValueChange={(value) => setCadence(value as TaskCadence)}>
            <SelectTrigger id="task-cadence">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="weekly">{t('cadence_weekly')}</SelectItem>
              <SelectItem value="monthly">{t('cadence_monthly')}</SelectItem>
              <SelectItem value="quarterly">{t('cadence_quarterly')}</SelectItem>
              <SelectItem value="yearly">{t('cadence_yearly')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {inMonths && (
          <div className="space-y-2">
            <Label htmlFor="task-month">{t(cadence === 'quarterly' ? 'field_months' : 'field_month')}</Label>
            <Select value={String(schedule.month)} onValueChange={(value) => setMonth(Number(value))}>
              <SelectTrigger id="task-month">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Array.from({ length: cadence === 'quarterly' ? 3 : 12 }, (_, i) => i + 1).map((option) => (
                  <SelectItem key={option} value={String(option)}>
                    {capitalize(
                      (cadence === 'quarterly' ? quarterlyMonths(option) : [option]).map((m) => monthName(m, locale)).join(', '),
                    )}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {cadence === 'weekly' ? (
          <div className="space-y-2">
            <Label htmlFor="task-weekday">{t('field_weekday')}</Label>
            <Select value={String(weekday)} onValueChange={(value) => setWeekday(Number(value))}>
              <SelectTrigger id="task-weekday">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[1, 2, 3, 4, 5, 6, 7].map((day) => (
                  <SelectItem key={day} value={String(day)}>
                    {capitalize(weekdayName(day, locale))}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : (
          <div className="space-y-2">
            <Label htmlFor="task-month-day">{t('field_month_day')}</Label>
            <Select value={String(monthDay)} onValueChange={(value) => setMonthDay(Number(value))}>
              <SelectTrigger id="task-month-day">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                  <SelectItem key={day} value={String(day)}>
                    {t('month_day_option', { day })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {monthDay > 28 && <p className="text-xs text-muted-foreground">{t('month_day_hint')}</p>}
          </div>
        )}
      </div>
      {rescheduled && <p className="text-xs text-muted-foreground">{t('reschedule_hint')}</p>}

      <div className="space-y-2">
        <Label htmlFor="task-owner">{t('field_owner')}</Label>
        <Select value={ownerOptions.some((m) => m.userId === owner) ? owner : ''} onValueChange={setOwner}>
          <SelectTrigger id="task-owner" aria-invalid={showErrors && ownerMissing}>
            <SelectValue placeholder={t('owner_picker')} />
          </SelectTrigger>
          <SelectContent>
            {ownerOptions.map((member) => (
              <SelectItem key={member.userId} value={member.userId}>
                {nameOf(member)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {rule ? (
        <div className="space-y-2">
          <Label htmlFor="task-client">{t('field_client')}</Label>
          <Input id="task-client" value={rule.companyName} disabled readOnly />
        </div>
      ) : (
        <fieldset className="space-y-2">
          <legend className="flex w-full items-center justify-between gap-2 text-xs font-medium">
            <span>{t('field_clients')}</span>
            <span className="font-normal text-muted-foreground tabular-nums">
              {t('clients_selected', { count: chosenInReach.length })}
            </span>
          </legend>
          <div className="flex items-center gap-2">
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('clients_search')}
              aria-label={t('clients_search')}
            />
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                setChosen((prev) => new Set([...prev, ...shownClients.filter((c) => ownerReach.has(c.id)).map((c) => c.id)]))
              }
            >
              {t('clients_all')}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setChosen(new Set())}>
              {t('clients_clear')}
            </Button>
          </div>
          <ul
            className={cn(
              'max-h-56 overflow-y-auto rounded-lg border border-border py-1',
              showErrors && clientsMissing && 'border-destructive',
            )}
          >
            {shownClients.map((client) => {
              const reached = ownerReach.has(client.id)
              return (
                <li key={client.id}>
                  <label
                    className={cn(
                      'flex min-h-9 cursor-pointer items-center gap-3 px-3 text-sm transition-colors duration-150 hover:bg-secondary/35',
                      !reached && 'cursor-default text-muted-foreground',
                    )}
                  >
                    <Checkbox
                      checked={reached && chosen.has(client.id)}
                      disabled={!reached}
                      onCheckedChange={(value) => toggleClient(client.id, value === true)}
                    />
                    <span className="min-w-0 flex-1 truncate">{client.name}</span>
                    {!reached && <span className="shrink-0 text-xs">{t('client_out_of_reach')}</span>}
                  </label>
                </li>
              )
            })}
          </ul>
          {(outOfReachChosen > 0 || shownClients.some((c) => !ownerReach.has(c.id))) && (
            <p className="text-xs text-muted-foreground">{t('clients_out_of_reach_hint')}</p>
          )}
          {showErrors && clientsMissing && <p className="text-xs text-destructive">{t('choose_clients')}</p>}
        </fieldset>
      )}

      <div className="space-y-2">
        <Label htmlFor="task-note">{t('field_note')}</Label>
        <Textarea id="task-note" value={note} maxLength={2000} rows={3} onChange={(e) => setNote(e.target.value)} />
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>
          {t('cancel')}
        </Button>
        <Button type="submit" loading={saving}>
          {rule ? t('save') : t('create')}
        </Button>
      </DialogFooter>
    </form>
  )
}
