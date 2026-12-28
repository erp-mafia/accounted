'use client'

import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFailure,
  DialogFooter,
  useDialogFailure,
  DialogConsequence,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { TH_CLASS, TD_CLASS, HOVER_REVEAL_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { ContextPicker } from '@/components/common/ContextPicker'
import { PageHeader } from '@/components/ui/page-header'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { isEntityType } from '@/lib/company/entity-type'
import { mileageCounterAccounts, type MileageCounterAccount } from '@/lib/mileage/counter-accounts'
import { applyRoutePrefill, locationSuggestions } from '@/lib/mileage/route-memory'
import type { RoutePrefill } from '@/lib/mileage/route-memory'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import {
  ArrowDownTrayIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  EllipsisHorizontalIcon,
  MapIcon,
  PencilIcon,
  PlusIcon,
  Square2StackIcon,
  TrashIcon,
} from '@/components/icons'
import type { MileageTrip, MileageVehicleType } from '@/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { parseDecimalInput } from '@/lib/money'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

interface TripFormState {
  trip_date: string
  vehicle_type: MileageVehicleType
  vehicle_registration: string
  odometer_start: string
  odometer_end: string
  distance_km: string
  from_location: string
  to_location: string
  purpose: string
  visited: string
  is_round_trip: boolean
  notes: string
}

/** A payroll run that still accepts lines, as the push-to-salary dialog lists it. */
interface OpenSalaryRun {
  id: string
  period_year: number
  period_month: number
  status: 'draft' | 'review'
}

interface RunEmployeeOption {
  id: string
  name: string
}

function monthBounds(month: string): { from: string; to: string } {
  const [y, m] = month.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` }
}

function emptyForm(): TripFormState {
  return {
    trip_date: todayIsoStockholm(),
    vehicle_type: 'own_car',
    vehicle_registration: '',
    odometer_start: '',
    odometer_end: '',
    distance_km: '',
    from_location: '',
    to_location: '',
    purpose: '',
    visited: '',
    is_round_trip: false,
    notes: '',
  }
}

function formFromTrip(trip: MileageTrip, keepDate: boolean): TripFormState {
  // The create form takes ONE-WAY km with a round-trip toggle that doubles on
  // save. The stored distance is always the full logged distance, so a copy
  // of a round trip must present the halved (one-way) value or saving would
  // double it again. Edit mode (keepDate) shows the stored total and never
  // re-doubles.
  const displayKm =
    !keepDate && trip.is_round_trip ? Number(trip.distance_km) / 2 : Number(trip.distance_km)
  return {
    trip_date: keepDate ? trip.trip_date : todayIsoStockholm(),
    vehicle_type: trip.vehicle_type,
    vehicle_registration: trip.vehicle_registration ?? '',
    odometer_start: keepDate && trip.odometer_start != null ? String(trip.odometer_start) : '',
    odometer_end: keepDate && trip.odometer_end != null ? String(trip.odometer_end) : '',
    distance_km: String(displayKm),
    from_location: trip.from_location,
    to_location: trip.to_location,
    purpose: trip.purpose,
    visited: trip.visited ?? '',
    is_round_trip: trip.is_round_trip,
    notes: trip.notes ?? '',
  }
}

export default function MileagePage() {
  const t = useTranslations('mileage')
  const tCommon = useTranslations('common')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite } = useCanWrite()

  const [trips, setTrips] = useState<MileageTrip[]>([])
  const [loading, setLoading] = useState(true)
  // The last read failed. With no trips on screen the list says so in place
  // of them; trips already on screen stay, with one line above them.
  const [loadFailed, setLoadFailed] = useState(false)
  const [month, setMonth] = useState<string>('all')

  const [formOpen, setFormOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<TripFormState>(emptyForm())
  const [showMore, setShowMore] = useState(false)
  const [saving, setSaving] = useState(false)
  const [formFailure, setFormFailure] = useDialogFailure(formOpen)
  // The trip whose delete is running; its row button waits until it answers.
  const [deletingId, setDeletingId] = useState<string | null>(null)
  // A row action that failed says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [prefill, setPrefill] = useState<RoutePrefill | null>(null)
  const [suggestStatus, setSuggestStatus] = useState<
    | { kind: 'idle' }
    | { kind: 'loading' }
    | { kind: 'none' }
    | { kind: 'applied'; fromLabel: string; toLabel: string }
  >({ kind: 'idle' })

  const [bookOpen, setBookOpen] = useState(false)
  const [bookFrom, setBookFrom] = useState('')
  const [bookTo, setBookTo] = useState('')
  const [bookEntryDate, setBookEntryDate] = useState(todayIsoStockholm())
  const [counterChoice, setCounterChoice] = useState<MileageCounterAccount | null>(null)
  const entityType = useCompanyOptional()?.company?.entity_type ?? null
  const [booking, setBooking] = useState(false)
  const [bookFailure, setBookFailure] = useDialogFailure(bookOpen)

  // Push to salary: the unbooked trips become a tax-free milersättning line on
  // one employee's row in a draft or review payroll run (POST
  // /api/mileage/salary-push), instead of a separate verifikat.
  const tSalary = useTranslations('salary')
  const [pushOpen, setPushOpen] = useState(false)
  const [pushRuns, setPushRuns] = useState<OpenSalaryRun[] | null>(null)
  // A failed read of the runs or of a run's employees says so in the dialog,
  // where the picker would be, instead of reading as "none".
  const [pushRunsFailed, setPushRunsFailed] = useState(false)
  const [pushEmployeesFailed, setPushEmployeesFailed] = useState(false)
  const [pushRunId, setPushRunId] = useState('')
  const [pushEmployees, setPushEmployees] = useState<RunEmployeeOption[] | null>(null)
  const [pushEmployeeId, setPushEmployeeId] = useState('')
  const [pushFrom, setPushFrom] = useState('')
  const [pushTo, setPushTo] = useState('')
  const [pushIncludeUnassigned, setPushIncludeUnassigned] = useState(true)
  const [pushing, setPushing] = useState(false)
  const [pushFailure, setPushFailure] = useDialogFailure(pushOpen)
  // Only the latest run's employee lookup may land: switching runs while one
  // is in flight must not show the previous run's employees.
  const pushEmployeesRequest = useRef(0)

  const loadTrips = useCallback(async () => {
    try {
      const res = await fetch('/api/mileage/trips')
      if (!res.ok) {
        setLoadFailed(true)
        return
      }
      const body = await res.json()
      setTrips(body.data || [])
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadTrips()
  }, [loadTrips])

  const months = useMemo(() => {
    const set = new Set(trips.map((trip) => trip.trip_date.slice(0, 7)))
    set.add(todayIsoStockholm().slice(0, 7))
    return [...set].sort().reverse()
  }, [trips])

  const visibleTrips = useMemo(
    () => (month === 'all' ? trips : trips.filter((trip) => trip.trip_date.startsWith(month))),
    [trips, month]
  )

  const draftTrips = useMemo(
    () => visibleTrips.filter((trip) => trip.status === 'draft'),
    [visibleTrips]
  )
  const draftKm = useMemo(
    () => Math.round(draftTrips.reduce((sum, trip) => sum + Number(trip.distance_km), 0) * 10) / 10,
    [draftTrips]
  )

  const suggestions = useMemo(() => locationSuggestions(trips), [trips])

  // The credit side depends on the legal form and on whose trips these are:
  // an enskild firma owner's own trips credit 2018, never skuld till anställda.
  const counterOptions = useMemo(() => {
    if (!isEntityType(entityType)) return []
    const ownerTrips = trips
      .filter((trip) => trip.status === 'draft' && trip.trip_date >= bookFrom && trip.trip_date <= bookTo)
      .every((trip) => !trip.employee_id)
    return mileageCounterAccounts(entityType, ownerTrips)
  }, [entityType, trips, bookFrom, bookTo])
  const counterAccount =
    counterChoice && counterOptions.includes(counterChoice) ? counterChoice : (counterOptions[0] ?? null)

  const openForm = (next: TripFormState, options: { editing?: string; more?: boolean } = {}) => {
    setEditingId(options.editing ?? null)
    setForm(next)
    setShowMore(options.more ?? false)
    setPrefill(null)
    invalidateSuggestLookup()
    setSuggestStatus({ kind: 'idle' })
    setFormOpen(true)
  }

  const openCreate = () => openForm(emptyForm())

  const openEdit = (trip: MileageTrip) =>
    openForm(formFromTrip(trip, true), {
      editing: trip.id,
      more: Boolean(trip.vehicle_registration || trip.odometer_start || trip.visited || trip.notes),
    })

  const openCopy = (trip: MileageTrip) => openForm(formFromTrip(trip, false))

  // Route memory: when the from/to pair matches an earlier trip, empty km and
  // purpose fields prefill from the latest match. Prefilled values are cleared
  // again if the route stops matching before they were touched; user-typed
  // input is never overwritten, and edit mode is untouched.
  const updateRouteField = (field: 'from_location' | 'to_location', value: string) => {
    const next = { ...form, [field]: value }
    if (!editingId) {
      const result = applyRoutePrefill(trips, next, prefill)
      next.distance_km = result.distance_km
      next.purpose = result.purpose
      setPrefill(result.prefill)
    }
    // A changed endpoint invalidates any suggestion hint for the old route,
    // including one still in flight.
    invalidateSuggestLookup()
    setSuggestStatus({ kind: 'idle' })
    setForm(next)
  }

  // A manual edit disowns that field's prefill so the hint disappears and the
  // value survives later route changes. The record itself is kept (even fully
  // disowned) as an offered-marker, so the same route never re-fills a field
  // the user deliberately emptied.
  const disownPrefill = (field: 'distance_km' | 'purpose') => {
    if (!prefill || !prefill[field]) return
    setPrefill({ ...prefill, [field]: '' })
  }

  // Distance suggestion (OpenStreetMap via our proxy), create mode only.
  // Deliberately click-triggered, never as-you-type: Nominatim's usage
  // policy forbids autocomplete-style traffic, and an explicit request is
  // also what makes overwriting the km field the user's own action. The
  // value stays fully editable afterwards.
  const canSuggestDistance =
    !editingId && form.from_location.trim().length >= 2 && form.to_location.trim().length >= 2

  // Any event that makes an in-flight lookup stale (route edit, manual km
  // edit, dialog close/reopen) bumps the generation; a response is applied
  // only if its generation is still current, so a slow lookup can never
  // write an old route's distance into a changed form.
  const suggestGeneration = useRef(0)

  const invalidateSuggestLookup = () => {
    suggestGeneration.current += 1
  }

  const suggestDistance = async () => {
    if (!canSuggestDistance || suggestStatus.kind === 'loading') return
    const from = form.from_location.trim()
    const to = form.to_location.trim()
    const generation = ++suggestGeneration.current
    setSuggestStatus({ kind: 'loading' })
    try {
      const res = await fetch(
        `/api/mileage/distance?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`
      )
      const body = res.ok ? await res.json() : null
      if (generation !== suggestGeneration.current) return
      if (typeof body?.data?.distance_km === 'number' && body.data.distance_km > 0) {
        disownPrefill('distance_km')
        setForm((prev) => ({ ...prev, distance_km: String(body.data.distance_km) }))
        setSuggestStatus({
          kind: 'applied',
          fromLabel: body.data.from_label,
          toLabel: body.data.to_label,
        })
      } else {
        setSuggestStatus({ kind: 'none' })
      }
    } catch {
      if (generation === suggestGeneration.current) setSuggestStatus({ kind: 'none' })
    }
  }

  const submitForm = async () => {
    setFormFailure(null)
    const km = parseDecimalInput(form.distance_km) ?? 0
    if (!(km > 0) || !form.from_location.trim() || !form.to_location.trim() || !form.purpose.trim()) {
      setFormFailure(t('form_incomplete'))
      return
    }
    setSaving(true)
    try {
      const payload = {
      trip_date: form.trip_date,
      vehicle_type: form.vehicle_type,
      vehicle_registration: form.vehicle_registration.trim() || null,
      odometer_start: form.odometer_start ? Number(form.odometer_start) : null,
      odometer_end: form.odometer_end ? Number(form.odometer_end) : null,
      // The round-trip toggle doubles the one-way distance on save; the stored
      // km always covers the full logged distance.
      distance_km: editingId ? km : form.is_round_trip ? km * 2 : km,
      from_location: form.from_location.trim(),
      to_location: form.to_location.trim(),
      purpose: form.purpose.trim(),
      visited: form.visited.trim() || null,
      is_round_trip: form.is_round_trip,
      notes: form.notes.trim() || null,
    }
      const res = await fetch(editingId ? `/api/mileage/trips/${editingId}` : '/api/mileage/trips', {
        method: editingId ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        setFormFailure(getErrorMessage(body, { locale: errorLocale, fallback: t('save_error') }))
        return
      }
      setFormOpen(false)
      toast({ title: editingId ? t('trip_updated') : t('trip_saved') })
      await loadTrips()
    } catch {
      setFormFailure(t('save_error'))
    } finally {
      setSaving(false)
    }
  }

  const deleteTrip = async (trip: MileageTrip) => {
    // One delete at a time: a second press while the first runs would find
    // the trip gone and answer with a bare 404.
    if (deletingId) return
    clearRowFailure()
    setDeletingId(trip.id)
    try {
      const res = await fetch(`/api/mileage/trips/${trip.id}`, { method: 'DELETE' })
      if (!res.ok) {
        // The server says why (a trip booked meanwhile is kept as underlag),
        // as the save does.
        const body = await res.json().catch(() => null)
        failRow(trip.id, getErrorMessage(body, { locale: errorLocale, fallback: t('delete_error') }))
        // A booked or already removed trip means the row on screen is out of
        // date: read the list again so it shows what the server holds.
        if (res.status === 404 || res.status === 409) await loadTrips()
        return
      }
      toast({ title: t('trip_deleted') })
      await loadTrips()
    } catch {
      failRow(trip.id, t('delete_error'))
    } finally {
      setDeletingId(null)
    }
  }

  /**
   * The month both dialogs open on: the one filtered on, else the oldest with
   * trips left to book. The current month held none in January, when
   * December's trips are booked.
   */
  const dialogMonth = () => {
    if (month !== 'all') return monthBounds(month)
    const oldest = draftTrips.reduce<string | null>(
      (min, trip) => (min === null || trip.trip_date < min ? trip.trip_date : min),
      null,
    )
    return monthBounds((oldest ?? todayIsoStockholm()).slice(0, 7))
  }

  const openBook = () => {
    const bounds = dialogMonth()
    setBookFrom(bounds.from)
    setBookTo(bounds.to)
    setBookEntryDate(bounds.to <= todayIsoStockholm() ? bounds.to : todayIsoStockholm())
    setBookOpen(true)
  }

  const submitBook = async () => {
    setBookFailure(null)
    setBooking(true)
    try {
      const res = await fetch('/api/mileage/book', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: bookFrom,
          to: bookTo,
          entry_date: bookEntryDate,
          ...(counterAccount ? { counter_account: counterAccount } : {}),
        }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setBookFailure(getErrorMessage(body, { locale: errorLocale, fallback: t('book_error') }))
        return
      }
      setBookOpen(false)
      toast({
        title: t('booked_title', {
          voucher: formatVoucher(body.data),
        }),
        description: t('booked_description', {
          count: body.data.trip_count,
          amount: formatCurrency(body.data.total_amount),
        }),
      })
      await loadTrips()
    } catch {
      setBookFailure(t('book_error'))
    } finally {
      setBooking(false)
    }
  }

  const loadRunEmployees = async (runId: string) => {
    const generation = ++pushEmployeesRequest.current
    setPushEmployees(null)
    setPushEmployeeId('')
    setPushEmployeesFailed(false)
    try {
      const res = await fetch(`/api/salary/runs/${runId}`)
      const body = await res.json().catch(() => null)
      if (generation !== pushEmployeesRequest.current) return
      if (!res.ok) {
        setPushEmployeesFailed(true)
        setPushEmployees([])
        return
      }
      const rows: Array<{
        employee_id: string
        employee: { first_name?: string | null; last_name?: string | null } | null
      }> = body?.data?.employees ?? []
      const options = rows.map((row) => ({
        id: row.employee_id,
        name:
          [row.employee?.first_name, row.employee?.last_name].filter(Boolean).join(' ') ||
          row.employee_id,
      }))
      setPushEmployees(options)
      if (options.length === 1) setPushEmployeeId(options[0].id)
    } catch {
      if (generation !== pushEmployeesRequest.current) return
      setPushEmployeesFailed(true)
      setPushEmployees([])
    }
  }

  const selectPushRun = (runId: string) => {
    setPushRunId(runId)
    void loadRunEmployees(runId)
  }

  const openPush = async () => {
    const bounds = dialogMonth()
    setPushFrom(bounds.from)
    setPushTo(bounds.to)
    setPushIncludeUnassigned(true)
    setPushRuns(null)
    setPushRunsFailed(false)
    setPushRunId('')
    setPushEmployees(null)
    setPushEmployeeId('')
    pushEmployeesRequest.current += 1
    setPushOpen(true)
    try {
      const res = await fetch('/api/salary/runs')
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setPushRunsFailed(true)
        setPushRuns([])
        return
      }
      const open = ((body?.data ?? []) as OpenSalaryRun[]).filter(
        (run) => run.status === 'draft' || run.status === 'review'
      )
      setPushRuns(open)
      if (open.length === 1) selectPushRun(open[0].id)
    } catch {
      setPushRunsFailed(true)
      setPushRuns([])
    }
  }

  const pushNamesEmployees = trips.some(
    (trip) => trip.status === 'draft' && trip.employee_id && trip.trip_date >= pushFrom && trip.trip_date <= pushTo,
  )

  const submitPush = async () => {
    if (!pushRunId || !pushEmployeeId) return
    setPushFailure(null)
    setPushing(true)
    try {
      const res = await fetch('/api/mileage/salary-push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          run_id: pushRunId,
          employee_id: pushEmployeeId,
          from: pushFrom,
          to: pushTo,
          include_unassigned: !pushNamesEmployees || pushIncludeUnassigned,
        }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setPushFailure(getErrorMessage(body, { locale: errorLocale, fallback: t('push_error') }))
        return
      }
      setPushOpen(false)
      toast({
        title: t('pushed_title'),
        description: t('booked_description', {
          count: body.data.trip_count,
          amount: formatCurrency(body.data.total_amount),
        }),
      })
      await loadTrips()
    } catch {
      setPushFailure(t('push_error'))
    } finally {
      setPushing(false)
    }
  }

  const exportHref = useMemo(() => {
    if (month === 'all') return '/api/mileage/export'
    const bounds = monthBounds(month)
    return `/api/mileage/export?from=${bounds.from}&to=${bounds.to}`
  }, [month])

  const monthLabel = month === 'all' ? t('all_months') : month
  // One primary in the top bar (Ny resa); settling the drafts (book them, or
  // send them to a payroll run instead) and the CSV export sit in its menu,
  // each behind the same gate as before.
  const canSettle = canWrite && draftTrips.length > 0
  const canExport = trips.length > 0

  return (
    <div className="space-y-8">
      <PageHeader
        title={t('title')}
        action={
          canWrite || canExport ? (
            <div className="flex items-center gap-2">
              {(canSettle || canExport) && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon-toolbar" aria-label={tCommon('more_options')}>
                      <EllipsisHorizontalIcon className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {canSettle && (
                      <>
                        <DropdownMenuItem onSelect={openBook}>{t('book_period')}</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => void openPush()}>{t('push_to_salary')}</DropdownMenuItem>
                      </>
                    )}
                    {canSettle && canExport && <DropdownMenuSeparator />}
                    {canExport && (
                      <DropdownMenuItem asChild>
                        <a href={exportHref} download>
                          <ArrowDownTrayIcon className="h-4 w-4" />
                          {t('export_csv')}
                        </a>
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {canWrite && (
                <Button size="toolbar" onClick={openCreate}>
                  <PlusIcon className="h-4 w-4" />
                  {t('new_trip')}
                </Button>
              )}
            </div>
          ) : undefined
        }
      />

      <div className="flex flex-wrap items-center gap-3">
        {draftTrips.length > 0 && (
          <p className="text-sm text-muted-foreground">
            {t('draft_summary', { count: draftTrips.length, km: draftKm })}
          </p>
        )}
        <div className="ml-auto flex items-center gap-2">
          <ContextPicker
            items={[
              { id: 'all', label: t('all_months') },
              ...months.map((m) => ({ id: m, label: m })),
            ]}
            value={month}
            onChange={setMonth}
            triggerLabel={monthLabel}
            ariaLabel={t('month_filter')}
          />
        </div>
      </div>

      {loadFailed && trips.length > 0 && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void loadTrips() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}

      {loading ? (
        <TableSkeleton
          rows={6}
          columns={[
            { bar: 'w-20' },
            { bar: 'w-40' },
            { bar: 'w-48', cell: 'w-full hidden sm:table-cell' },
            { bar: 'w-10', right: true },
            { bar: 'w-16', right: true },
          ]}
        />
      ) : loadFailed && trips.length === 0 ? (
        <LoadError title={t('load_error')} onRetry={() => void loadTrips()} />
      ) : visibleTrips.length === 0 && trips.length > 0 ? (
        <p className="py-3 text-[13px] text-muted-foreground">{t('no_trips_in_month')}</p>
      ) : visibleTrips.length === 0 ? (
        <EmptyState
          icon={MapIcon}
          title={t('empty_title')}
          description={t('empty_description')}
          actionLabel={canWrite ? t('new_trip') : undefined}
          onAction={canWrite ? openCreate : undefined}
        />
      ) : (
        // One-line rows (convention 4): purpose truncates with the full text
        // in the tooltip and steps aside on a phone; the wrapper scrolls
        // instead of the page.
        <div className="-mx-2 overflow-x-auto">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={TH_CLASS}>{t('col_date')}</th>
              <th className={TH_CLASS}>{t('col_route')}</th>
              <th className={`${TH_CLASS} hidden w-full sm:table-cell`}>{t('col_purpose')}</th>
              <th className={`${TH_CLASS} text-right`}>{t('col_km')}</th>
              <th className={TH_CLASS}>{t('col_status')}</th>
              <th className={TH_CLASS} />
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {visibleTrips.map((trip) => (
              <Fragment key={trip.id}>
              <tr className="group hover:bg-secondary/35">
                <td className={`${TD_CLASS} tabular-nums whitespace-nowrap`}>
                  {formatDate(trip.trip_date)}
                </td>
                <td className={`${TD_CLASS} whitespace-nowrap`}>
                  {trip.from_location} – {trip.to_location}
                  {trip.is_round_trip ? ` ${t('round_trip_suffix')}` : ''}
                </td>
                <td
                  className={`${TD_CLASS} hidden max-w-0 truncate text-muted-foreground sm:table-cell`}
                  title={trip.purpose}
                >
                  {trip.purpose}
                </td>
                <td className={`${TD_CLASS} text-right tabular-nums`}>
                  {Number(trip.distance_km).toLocaleString('sv-SE')}
                </td>
                <td className={TD_CLASS}>
                  {trip.status === 'draft' ? (
                    <Badge variant="outline">{t('status_draft')}</Badge>
                  ) : trip.salary_run_id ? (
                    // Repaid with that salary, and booked with it, not by a verifikat of its own.
                    <Link href={`/salary/runs/${trip.salary_run_id}`} className={cn(QUIET_LINK_CLASS, 'whitespace-nowrap')}>
                      {t('status_on_salary_run')}
                    </Link>
                  ) : trip.journal_entry_id ? (
                    <Link href={`/bookkeeping/${trip.journal_entry_id}`} className={QUIET_LINK_CLASS}>
                      {t('status_booked')}
                    </Link>
                  ) : (
                    <span className="text-xs text-muted-foreground">{t('status_booked')}</span>
                  )}
                </td>
                <td className={`${TD_CLASS} text-right whitespace-nowrap`}>
                  {canWrite && (
                    <span className={HOVER_REVEAL_CLASS}>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={t('copy_trip')}
                        onClick={() => openCopy(trip)}
                      >
                        <Square2StackIcon className="h-4 w-4" />
                      </Button>
                      {trip.status === 'draft' && (
                        <>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={t('edit_trip')}
                            onClick={() => openEdit(trip)}
                          >
                            <PencilIcon className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={t('delete_trip')}
                            loading={deletingId === trip.id}
                            disabled={deletingId !== null}
                            onClick={() => deleteTrip(trip)}
                          >
                            {deletingId !== trip.id && <TrashIcon className="h-4 w-4" />}
                          </Button>
                        </>
                      )}
                    </span>
                  )}
                </td>
              </tr>
              {failureFor(trip.id) && (
                <tr>
                  <td colSpan={6} className="px-2 pb-2">
                    <RowFailure>{failureFor(trip.id)}</RowFailure>
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
        </div>
      )}

      <Dialog
        open={formOpen}
        onOpenChange={(open) => {
          if (!open) invalidateSuggestLookup()
          setFormOpen(open)
        }}
      >
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{editingId ? t('edit_trip') : t('new_trip')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="trip_date">{t('field_date')}</Label>
                <Input
                  id="trip_date"
                  type="date"
                  value={form.trip_date}
                  onChange={(e) => setForm({ ...form, trip_date: e.target.value })}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="vehicle_type">{t('field_vehicle')}</Label>
                <Select
                  value={form.vehicle_type}
                  onValueChange={(v) => {
                    setForm({ ...form, vehicle_type: v as MileageVehicleType })
                    // Regnr is required for a förmånsbil; surface the field.
                    if (v !== 'own_car') setShowMore(true)
                  }}
                >
                  <SelectTrigger id="vehicle_type">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="own_car">{t('vehicle_own_car')}</SelectItem>
                    <SelectItem value="company_car_fossil">{t('vehicle_company_fossil')}</SelectItem>
                    <SelectItem value="company_car_electric">{t('vehicle_company_electric')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="from_location">{t('field_from')}</Label>
                <Input
                  id="from_location"
                  list="mileage-locations"
                  value={form.from_location}
                  onChange={(e) => updateRouteField('from_location', e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="to_location">{t('field_to')}</Label>
                <Input
                  id="to_location"
                  list="mileage-locations"
                  value={form.to_location}
                  onChange={(e) => updateRouteField('to_location', e.target.value)}
                />
              </div>
            </div>
            <datalist id="mileage-locations">
              {suggestions.map((location) => (
                <option key={location} value={location} />
              ))}
            </datalist>
            <div className="space-y-2">
              <Label htmlFor="purpose">{t('field_purpose')}</Label>
              <Input
                id="purpose"
                value={form.purpose}
                placeholder={t('purpose_placeholder')}
                onChange={(e) => {
                  disownPrefill('purpose')
                  setForm({ ...form, purpose: e.target.value })
                }}
              />
              {Boolean(prefill?.purpose) && (
                <p className="text-xs text-muted-foreground">{t('route_prefill_hint')}</p>
              )}
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="distance_km">
                    {editingId ? t('field_km_total') : t('field_km')}
                  </Label>
                  {!editingId && (
                    <button
                      type="button"
                      className="text-xs text-muted-foreground hover:text-foreground transition-colors duration-150 disabled:opacity-50 disabled:pointer-events-none"
                      disabled={!canSuggestDistance || suggestStatus.kind === 'loading'}
                      onClick={suggestDistance}
                    >
                      {suggestStatus.kind === 'loading'
                        ? t('distance_suggest_loading')
                        : t('distance_suggest_action')}
                    </button>
                  )}
                </div>
                <Input
                  id="distance_km"
                  inputMode="decimal"
                  value={form.distance_km}
                  onChange={(e) => {
                    disownPrefill('distance_km')
                    invalidateSuggestLookup()
                    setSuggestStatus((s) => (s.kind === 'applied' ? { kind: 'idle' } : s))
                    setForm({ ...form, distance_km: e.target.value })
                  }}
                />
                {Boolean(prefill?.distance_km) && (
                  <p className="text-xs text-muted-foreground">{t('route_prefill_hint')}</p>
                )}
                {suggestStatus.kind === 'none' && (
                  <p className="text-xs text-muted-foreground">{t('distance_suggestion_none')}</p>
                )}
                {suggestStatus.kind === 'applied' && (
                  <p
                    className="text-xs text-muted-foreground"
                    title={`${suggestStatus.fromLabel} → ${suggestStatus.toLabel}`}
                  >
                    {t('distance_suggestion_route', {
                      from: suggestStatus.fromLabel.split(',')[0],
                      to: suggestStatus.toLabel.split(',')[0],
                    })}
                    {' · '}
                    <a
                      href="https://www.openstreetmap.org/copyright"
                      target="_blank"
                      rel="noreferrer"
                      className="underline hover:text-foreground"
                    >
                      © OpenStreetMap contributors
                    </a>
                  </p>
                )}
              </div>
              {!editingId && (
                <div className="flex items-end pb-2">
                  <label className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={form.is_round_trip}
                      onCheckedChange={(v) => setForm({ ...form, is_round_trip: v === true })}
                    />
                    {t('field_round_trip')}
                  </label>
                </div>
              )}
            </div>

            <button
              type="button"
              className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors duration-150"
              onClick={() => setShowMore(!showMore)}
            >
              {showMore ? <ChevronUpIcon className="h-4 w-4" /> : <ChevronDownIcon className="h-4 w-4" />}
              {t('more_fields')}
            </button>
            {showMore && (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="vehicle_registration">{t('field_regnr')}</Label>
                    <Input
                      id="vehicle_registration"
                      value={form.vehicle_registration}
                      onChange={(e) => setForm({ ...form, vehicle_registration: e.target.value })}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="odometer_start">{t('field_odometer_start')}</Label>
                    <Input
                      id="odometer_start"
                      inputMode="numeric"
                      value={form.odometer_start}
                      onChange={(e) => setForm({ ...form, odometer_start: e.target.value })}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="odometer_end">{t('field_odometer_end')}</Label>
                    <Input
                      id="odometer_end"
                      inputMode="numeric"
                      value={form.odometer_end}
                      onChange={(e) => setForm({ ...form, odometer_end: e.target.value })}
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="visited">{t('field_visited')}</Label>
                  <Input
                    id="visited"
                    value={form.visited}
                    onChange={(e) => setForm({ ...form, visited: e.target.value })}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="notes">{t('field_notes')}</Label>
                  <Input
                    id="notes"
                    value={form.notes}
                    onChange={(e) => setForm({ ...form, notes: e.target.value })}
                  />
                </div>
              </div>
            )}

            <DialogFooter>
              {formFailure && <DialogFailure>{formFailure}</DialogFailure>}
              <Button variant="ghost" onClick={() => setFormOpen(false)}>
                {t('cancel')}
              </Button>
              <Button loading={saving} onClick={submitForm} disabled={saving}>
                {t('save_trip')}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={bookOpen} onOpenChange={setBookOpen}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('book_period')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="book_from">{t('field_period_from')}</Label>
                <Input
                  id="book_from"
                  type="date"
                  value={bookFrom}
                  onChange={(e) => setBookFrom(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="book_to">{t('field_period_to')}</Label>
                <Input
                  id="book_to"
                  type="date"
                  value={bookTo}
                  onChange={(e) => setBookTo(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="book_entry_date">{t('field_entry_date')}</Label>
              <Input
                id="book_entry_date"
                type="date"
                value={bookEntryDate}
                onChange={(e) => setBookEntryDate(e.target.value)}
              />
            </div>
            {counterAccount && (
              <div className="space-y-2">
                <Label htmlFor="counter_account">{t('field_counter_account')}</Label>
                <Select
                  value={counterAccount}
                  onValueChange={(v) => setCounterChoice(v as MileageCounterAccount)}
                >
                  <SelectTrigger id="counter_account">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {counterOptions.map((account) => (
                      <SelectItem key={account} value={account}>
                        {t(`counter_${account}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <p className="text-sm text-muted-foreground">{t('book_explainer')}</p>
            <DialogFooter>
              {bookFailure ? (
                <DialogFailure>{bookFailure}</DialogFailure>
              ) : bookEntryDate ? (
                <DialogConsequence>{t('book_consequence', { date: formatDate(bookEntryDate) })}</DialogConsequence>
              ) : null}
              <Button variant="ghost" onClick={() => setBookOpen(false)}>
                {t('cancel')}
              </Button>
              <Button loading={booking} onClick={submitBook} disabled={booking}>
                {t('confirm_book')}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={pushOpen} onOpenChange={setPushOpen}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('push_title')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            {pushRuns === null ? (
              <LateReveal className="space-y-2" role="status">
                <Skeleton className="h-9 w-full" />
                <Skeleton className="h-9 w-full" />
              </LateReveal>
            ) : pushRunsFailed ? (
              <LoadError title={t('runs_load_error')} onRetry={() => void openPush()} />
            ) : pushRuns.length === 0 ? (
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">{t('push_no_runs')}</p>
                <Button variant="outline" asChild>
                  <Link href="/salary">{t('push_go_to_salary')}</Link>
                </Button>
              </div>
            ) : (
              <>
                <div className="space-y-2">
                  <Label htmlFor="push_run">{t('field_salary_run')}</Label>
                  <Select value={pushRunId} onValueChange={selectPushRun}>
                    <SelectTrigger id="push_run">
                      <SelectValue placeholder={t('push_choose')} />
                    </SelectTrigger>
                    <SelectContent>
                      {pushRuns.map((run) => (
                        <SelectItem key={run.id} value={run.id}>
                          {t('run_option', {
                            period: `${run.period_year}-${String(run.period_month).padStart(2, '0')}`,
                            status: tSalary(run.status === 'draft' ? 'status_draft' : 'status_review'),
                          })}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {pushRunId && (
                  <div className="space-y-2">
                    <Label htmlFor="push_employee">{t('field_employee')}</Label>
                    {pushEmployees === null ? (
                      <LateReveal>
                        <Skeleton className="h-9 w-full" />
                      </LateReveal>
                    ) : pushEmployeesFailed ? (
                      <div className="flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground" role="alert">
                        <span>{t('runs_load_error')}</span>
                        <Button variant="link" onClick={() => void loadRunEmployees(pushRunId)}>
                          {tCommon('retry')}
                        </Button>
                      </div>
                    ) : pushEmployees.length === 0 ? (
                      <p className="text-sm text-muted-foreground">{t('push_no_employees')}</p>
                    ) : (
                      <Select value={pushEmployeeId} onValueChange={setPushEmployeeId}>
                        <SelectTrigger id="push_employee">
                          <SelectValue placeholder={t('push_choose')} />
                        </SelectTrigger>
                        <SelectContent>
                          {pushEmployees.map((employee) => (
                            <SelectItem key={employee.id} value={employee.id}>
                              {employee.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="push_from">{t('field_period_from')}</Label>
                    <Input
                      id="push_from"
                      type="date"
                      value={pushFrom}
                      onChange={(e) => setPushFrom(e.target.value)}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="push_to">{t('field_period_to')}</Label>
                    <Input
                      id="push_to"
                      type="date"
                      value={pushTo}
                      onChange={(e) => setPushTo(e.target.value)}
                    />
                  </div>
                </div>
                {/* A choice only where some trips name an employee: without
                    any, unticking it left nothing to send. */}
                {pushNamesEmployees && (
                  <label className="flex cursor-pointer items-start gap-3 text-sm">
                    <Checkbox
                      checked={pushIncludeUnassigned}
                      onCheckedChange={(v) => setPushIncludeUnassigned(v === true)}
                      className="mt-0.5"
                    />
                    <span>{t('push_include_unassigned')}</span>
                  </label>
                )}
                <p className="text-sm text-muted-foreground">{t('push_explainer')}</p>
              </>
            )}
            <DialogFooter>
              {pushFailure && <DialogFailure>{pushFailure}</DialogFailure>}
              <Button variant="ghost" onClick={() => setPushOpen(false)}>
                {t('cancel')}
              </Button>
              {pushRuns !== null && pushRuns.length > 0 && (
                <Button
                  onClick={submitPush}
                  loading={pushing}
                  disabled={!pushRunId || !pushEmployeeId}
                >
                  {t('confirm_push')}
                </Button>
              )}
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
