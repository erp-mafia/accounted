'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useDialogFailure,
} from '@/components/ui/dialog'
import { AttnLine } from '@/components/ui/attn-line'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { useToast } from '@/components/ui/use-toast'
import { formatCurrency, formatDate } from '@/lib/utils'
import { answerOf } from '@/lib/browser/answer'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'

type BenefitType = 'bike' | 'car' | 'meals' | 'housing' | 'wellness' | 'other'

interface EmployeeBenefit {
  id: string
  benefit_type: BenefitType
  description: string
  monthly_value: number
  valid_from: string
  valid_to: string | null
  metadata: Record<string, unknown>
  is_active: boolean
}

// Swedish defaults written to the DB when the description is left empty:
// stored data stays Swedish regardless of the viewer's UI locale.
const BENEFIT_LABELS: Record<BenefitType, string> = {
  bike: 'Cykelförmån',
  car: 'Bilförmån',
  meals: 'Kostförmån',
  housing: 'Bostadsförmån',
  wellness: 'Friskvård (skattepliktig del)',
  other: 'Övrig förmån',
}

// In-row text action: underlined so it reads as an action next to plain
// values, the hairline underline darkening on hover (same idiom as the
// invoice detail rows).
const ROW_ACTION_CLASS =
  'text-xs text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] transition-colors duration-150 hover:text-foreground hover:decoration-foreground disabled:opacity-50'

export function EmployeeBenefitsPanel({ employeeId, canWrite }: { employeeId: string; canWrite: boolean }) {
  const t = useTranslations('salary_employee')
  const tCommon = useTranslations('common')
  const { toast } = useToast()
  const [benefits, setBenefits] = useState<EmployeeBenefit[]>([])
  const [loading, setLoading] = useState(true)
  // The list could not be read: say so with "Försök igen" rather than
  // "no benefits", which would be a claim about the employee.
  const [loadFailed, setLoadFailed] = useState(false)
  const [adding, setAdding] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [addFailure, setAddFailure] = useDialogFailure(adding)
  // `lastDay` is the day as typed: '' when the field holds no date, null for a benefit that is to go on.
  const [ending, setEnding] = useState<(EmployeeBenefit & { lastDay: string | null }) | null>(null)
  const [removing, setRemoving] = useState<EmployeeBenefit | null>(null)

  const [type, setType] = useState<BenefitType>('bike')
  const [description, setDescription] = useState('')
  const [monthlyValue, setMonthlyValue] = useState('')
  const [annualMarketValue, setAnnualMarketValue] = useState('')
  const [validFrom, setValidFrom] = useState(() => todayIsoStockholm())
  const [validTo, setValidTo] = useState('')

  async function load() {
    setLoading(true)
    const { ok, result } = await answerOf<{ data: EmployeeBenefit[] }>(fetch(`/api/salary/employees/${employeeId}/benefits`))
    if (ok) setBenefits(result.data ?? [])
    setLoadFailed(!ok)
    setLoading(false)
  }

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employeeId])

  function reset() {
    setType('bike')
    setDescription('')
    setMonthlyValue('')
    setAnnualMarketValue('')
    setValidFrom(todayIsoStockholm())
    setValidTo('')
    setAdding(false)
  }

  async function handleAdd() {
    setSubmitting(true)
    setAddFailure(null)
    const body: Record<string, unknown> = {
      benefit_type: type,
      description: description || BENEFIT_LABELS[type],
      valid_from: validFrom,
    }
    if (validTo) body.valid_to = validTo
    if (type === 'bike') {
      body.annual_market_value = parseFloat(annualMarketValue) || 0
    } else {
      body.monthly_value = parseFloat(monthlyValue) || 0
    }

    const { ok, status, result, lost } = await answerOf(
      fetch(`/api/salary/employees/${employeeId}/benefits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )

    if (ok) {
      toast({ title: t('benefits_added') })
      reset()
      await load()
    } else if (lost) {
      // It may be saved, and a second one is taxed twice: the list, read again, says which.
      setAddFailure(tCommon('save_no_answer'))
      void load()
    } else {
      setAddFailure(`${t('benefits_save_failed')}: ${getErrorMessage(result, { statusCode: status })}`)
    }
    setSubmitting(false)
  }

  // The two below run inside their confirm: why one failed stays there, said in its footer.
  async function handleEnd() {
    if (!ending) return
    const { ok, status, result, lost } = await answerOf(
      fetch(`/api/salary/employees/${employeeId}/benefits/${ending.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ valid_to: ending.lastDay }),
      }),
    )
    if (ok || lost) void load()
    if (lost) return tCommon('save_no_answer')
    if (!ok) return `${t('benefits_save_failed')}: ${getErrorMessage(result, { statusCode: status })}`
    toast({ title: t(ending.lastDay ? 'benefits_end_saved' : 'benefits_end_cleared') })
  }

  async function handleDelete() {
    if (!removing) return
    const { ok, result, lost } = await answerOf<{ data: { deactivated?: boolean } }>(
      fetch(`/api/salary/employees/${employeeId}/benefits/${removing.id}`, { method: 'DELETE' }),
    )
    if (ok || lost) void load()
    if (lost) return t('benefits_remove_no_answer')
    if (!ok) return t('benefits_remove_failed')
    // A benefit that a payslip line already derives from is kept and
    // switched off rather than deleted (provenance, #2695). It leaves this
    // list either way, but a draft run keeps the derived line until it is
    // recalculated, so say so.
    toast({
      title: t('benefits_removed'),
      description: result.data?.deactivated ? t('benefits_deactivated_hint') : undefined,
    })
  }

  const openEnd = (b: EmployeeBenefit) => setEnding({ ...b, lastDay: b.valid_to ?? todayIsoStockholm() })

  // The description defaults to the Swedish type label when left empty on
  // creation; repeating it next to the type says nothing.
  const ownDescription = (b: EmployeeBenefit) =>
    [t(`benefits_type_${b.benefit_type}`), BENEFIT_LABELS[b.benefit_type]].includes(b.description) ? '' : b.description
  const nameOf = (b: EmployeeBenefit | null) => (b ? ownDescription(b) || t(`benefits_type_${b.benefit_type}`) : '')

  const previewMonthlyBike = (() => {
    const annual = parseFloat(annualMarketValue) || 0
    return Math.max(0, annual - 3000) / 12
  })()

  return (
    <DetailSection
      kicker={t('benefits_title')}
      help={<HelpPopover>{t('benefits_help')}</HelpPopover>}
      aside={
        canWrite ? (
          <Button type="button" variant="outline" className="-my-1" onClick={() => setAdding(true)}>
            {t('benefits_add')}
          </Button>
        ) : undefined
      }
    >
      {loadFailed && !loading && benefits.length > 0 && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void load() }}>{tCommon('refresh_failed')}</AttnLine>
      )}
      {loading ? (
        <LateReveal className="space-y-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </LateReveal>
      ) : loadFailed && benefits.length === 0 ? (
        <LoadError onRetry={() => void load()} />
      ) : benefits.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('benefits_empty')}</p>
      ) : (
        <ul className="divide-y-hairline text-sm">
          {benefits.map((b) => {
            return (
              <li key={b.id} className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 py-2">
                <span className="min-w-0 truncate">
                  {t(`benefits_type_${b.benefit_type}`)}
                  {ownDescription(b) && (
                    <span className="text-muted-foreground">{' · '}{ownDescription(b)}</span>
                  )}
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {formatDate(b.valid_from)} → {b.valid_to ? formatDate(b.valid_to) : t('benefits_ongoing')}
                </span>
                <span className="ml-auto tabular-nums">
                  {formatCurrency(b.monthly_value)}
                  <span className="text-muted-foreground">{t('benefits_per_month')}</span>
                </span>
                {canWrite && (
                  <>
                    <button type="button" onClick={() => openEnd(b)} className={ROW_ACTION_CLASS}>
                      {t(b.valid_to ? 'benefits_change_end' : 'benefits_end')}
                    </button>
                    <button type="button" onClick={() => setRemoving(b)} className={ROW_ACTION_CLASS}>
                      {t('benefits_remove')}
                    </button>
                  </>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {/* Add dialog (convention 13: centered modal for create). Closing by
          Escape or backdrop is the same as Avbryt; both are held while a
          save is in flight. */}
      <Dialog
        open={adding}
        onOpenChange={(open) => {
          if (!open && !submitting) reset()
        }}
      >
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('benefits_add')}</DialogTitle>
            <DialogDescription>{t('benefits_help')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="benefit_type">{t('benefits_type')}</Label>
                <Select value={type} onValueChange={(v) => setType(v as BenefitType)}>
                  <SelectTrigger id="benefit_type">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(BENEFIT_LABELS) as BenefitType[]).map(k => (
                      <SelectItem key={k} value={k}>{t(`benefits_type_${k}`)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="benefit_description">{t('benefits_description')}</Label>
                <Input
                  id="benefit_description"
                  value={description}
                  onChange={e => setDescription(e.target.value)}
                  placeholder={t(`benefits_type_${type}`)}
                />
              </div>
            </div>

            {type === 'bike' ? (
              <div className="space-y-2">
                <Label htmlFor="annual_market_value">{t('benefits_annual_market_value')}</Label>
                <Input
                  id="annual_market_value"
                  type="number"
                  step="1"
                  min="0"
                  value={annualMarketValue}
                  onChange={e => setAnnualMarketValue(e.target.value)}
                  placeholder={t('benefits_annual_market_value_placeholder')}
                  className="max-w-xs"
                />
                <p className="text-xs text-muted-foreground">
                  {t('benefits_bike_hint')}
                  {parseFloat(annualMarketValue) > 0 && (
                    <span className="ml-1">
                      {t('benefits_monthly_value_preview')} <strong className="tabular-nums">{formatCurrency(previewMonthlyBike)}</strong>
                    </span>
                  )}
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                <Label htmlFor="monthly_value">{t('benefits_monthly_value')}</Label>
                <Input
                  id="monthly_value"
                  type="number"
                  step="1"
                  min="0"
                  value={monthlyValue}
                  onChange={e => setMonthlyValue(e.target.value)}
                  className="max-w-xs"
                />
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="valid_from">{t('benefits_valid_from')}</Label>
                <Input id="valid_from" type="date" value={validFrom} onChange={e => setValidFrom(e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="valid_to">{t('benefits_valid_to')}</Label>
                <Input id="valid_to" type="date" value={validTo} onChange={e => setValidTo(e.target.value)} />
              </div>
            </div>
          </div>

          <DialogFooter>
            {addFailure && <DialogFailure>{addFailure}</DialogFailure>}
            <Button type="button" variant="ghost" onClick={reset} disabled={submitting}>{t('form_cancel')}</Button>
            <Button type="button" onClick={handleAdd} loading={submitting}>
              {t('form_save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={ending !== null}
        onOpenChange={(open) => (open ? null : setEnding(null))}
        title={t('benefits_end_title', { name: nameOf(ending) })}
        description={`${t('benefits_end_description')}${ending?.benefit_type === 'car' ? ` ${t('benefits_end_car')}` : ''}`}
        confirmLabel={t('form_save')}
        confirmDisabled={ending?.lastDay === ''}
        onConfirm={handleEnd}
      >
        {ending && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="end_valid_from">{t('benefits_valid_from')}</Label>
                <Input id="end_valid_from" type="date" value={ending.valid_from} disabled />
              </div>
              <div className="space-y-2">
                <Label htmlFor="end_valid_to">{t('benefits_end_valid_to')}</Label>
                <Input
                  id="end_valid_to"
                  type="date"
                  value={ending.lastDay ?? ''}
                  disabled={ending.lastDay === null}
                  onChange={e => setEnding({ ...ending, lastDay: e.target.value })}
                />
              </div>
            </div>
            {ending.valid_to && (
              <label className="flex items-start gap-2 text-sm">
                <Checkbox
                  id="end_goes_on"
                  className="mt-0.5"
                  checked={ending.lastDay === null}
                  onCheckedChange={(v) => setEnding({ ...ending, lastDay: v === true ? null : ending.valid_to })}
                />
                {t('benefits_end_goes_on')}
              </label>
            )}
          </div>
        )}
      </ConfirmDialog>

      {/* Removing is for a mistake: a benefit that has ended is ended, or a
          correction of a month it was in is calculated without it. */}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => (open ? null : setRemoving(null))}
        title={t('benefits_remove_title', { name: nameOf(removing) })}
        description={t('benefits_remove_description')}
        confirmLabel={t('benefits_remove')}
        destructive
        onConfirm={handleDelete}
        secondaryLabel={removing && !removing.valid_to ? t('benefits_end') : undefined}
        onSecondary={() => removing && openEnd(removing)}
      />
    </DetailSection>
  )
}
