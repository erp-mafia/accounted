'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { DocumentArrowUpIcon, DocumentTextIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { FileDropzone } from '@/components/ui/file-dropzone'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { TOTAL_TD_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { parseAmountInput, roundOre } from '@/lib/money'
import { useEmployees } from '@/lib/reference-data/hooks'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import type { SalaryPayType } from '@/types'
import type { CodeDecision, PlanCode, PlanPerson } from '@/lib/salary/pay-import/plan'
import { rangeDays } from '@/lib/salary/pay-import/range-days'
import type { PayImportDecisionsState, PayImportPreviewData, PayImportResult } from './types'

/** The line types a pay type made from a file code is usually built on. The server refuses any a pay input may not carry. */
const NEW_PAY_TYPE_ITEM_TYPES = [
  'other',
  'overtime',
  'bonus',
  'commission',
  'traktamente_taxfree',
  'traktamente_taxable',
  'mileage_taxfree',
  'mileage_taxable',
  'gross_deduction_other',
  'net_deduction_other',
] as const

const SKIP = '__skip'
const CREATE = '__create'

/** A file code as a pay type code: a-z, digits, dot, dash and underscore, at most 20 characters. */
function payTypeCodeFrom(code: string): string {
  const ascii = code
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '')
    .slice(0, 20)
  return /^[A-Za-z0-9]/.test(ascii) ? ascii : `K${ascii}`.slice(0, 20)
}

interface PayImportDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The draft run the dialog was opened from: its period and avvikelseperiod, for context. */
  run?: { period: string; from: string; to: string } | null
  onDone: (result: PayImportResult) => void
}

/**
 * Läs in löneunderlag: a PAXml or CSV file from a time or HR system read
 * into the payroll registers (lib/salary/pay-import). The file is read and
 * previewed first, and nothing is written until "Läs in". What the file
 * holds is shown by where it goes; only what the import cannot settle by
 * itself asks for a choice (a pay code without a pay type, someone without an
 * employee number), and each choice previews again. With nothing left to
 * choose, the rows per employee are shown and the footer says what is saved.
 */
export function PayImportDialog({ open, onOpenChange, run = null, onDone }: PayImportDialogProps) {
  const t = useTranslations('pay_import')
  const tLine = useTranslations('salary_run_employee')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { employees } = useEmployees({ includeInactive: true })
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<PayImportPreviewData | null>(null)
  const [decisions, setDecisions] = useState<PayImportDecisionsState>({ codes: {}, employees: {} })
  const [payTypes, setPayTypes] = useState<SalaryPayType[]>([])
  const [busy, setBusy] = useState<'preview' | 'commit' | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let live = true
    void fetch('/api/salary/pay-types')
      .then((res) => (res.ok ? res.json() : { data: [] }))
      .then((body: { data?: SalaryPayType[] }) => {
        if (live) setPayTypes((body.data ?? []).filter((p) => p.is_active))
      })
    return () => {
      live = false
    }
  }, [open])

  function reset() {
    setFile(null)
    setPreview(null)
    setDecisions({ codes: {}, employees: {} })
    setError(null)
    setBusy(null)
  }

  async function send(path: string, target: File, chosen: PayImportDecisionsState) {
    const form = new FormData()
    form.append('file', target)
    form.append('decisions', JSON.stringify(chosen))
    try {
      const res = await fetch(path, { method: 'POST', body: form })
      const body: unknown = await res.json().catch(() => null)
      if (!res.ok) return { ok: false as const, message: getErrorMessage(body, { statusCode: res.status, locale }) }
      return { ok: true as const, data: (body as { data: unknown }).data }
    } catch (err) {
      return { ok: false as const, message: getErrorMessage(err, { locale }) }
    }
  }

  async function read(target: File, chosen: PayImportDecisionsState) {
    setBusy('preview')
    setError(null)
    const answer = await send('/api/salary/pay-import/preview', target, chosen)
    setBusy(null)
    if (!answer.ok) {
      setError(answer.message)
      return
    }
    const data = answer.data as PayImportPreviewData
    setPreview(data)
    // A suggested employee (the file's name, no employee number yet) is taken as the choice.
    const suggested = data.plan.people.filter((p) => p.suggestion && !chosen.employees[p.number])
    if (suggested.length > 0) {
      const next = {
        ...chosen,
        employees: {
          ...chosen.employees,
          ...Object.fromEntries(suggested.map((p) => [p.number, { employee_id: p.suggestion!, save_number: true }])),
        },
      }
      setDecisions(next)
      void read(target, next)
    }
  }

  function pick(next: File) {
    reset()
    setFile(next)
    void read(next, { codes: {}, employees: {} })
  }

  function decide(next: PayImportDecisionsState) {
    setDecisions(next)
    if (file) void read(file, next)
  }

  async function commit() {
    if (!file) return
    setBusy('commit')
    setError(null)
    const answer = await send('/api/salary/pay-import', file, decisions)
    setBusy(null)
    if (!answer.ok) {
      setError(answer.message)
      return
    }
    toast({ title: t('done_toast') })
    onDone(answer.data as PayImportResult)
    onOpenChange(false)
    reset()
  }

  const plan = preview?.plan
  const blocking = plan?.blocking ?? []
  const ready = !!plan && blocking.length === 0 && !preview?.refusal && !busy
  const savedRows = plan ? plan.totals.worked_days + plan.totals.absence_days + plan.totals.pay_inputs : 0
  const employeeName = useMemo(() => {
    const names = new Map(employees.map((e) => [e.id, `${e.first_name} ${e.last_name}`.trim()]))
    return (id: string | null) => (id ? (names.get(id) ?? '') : '')
  }, [employees])

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy === 'commit') return
        onOpenChange(next)
        if (!next) reset()
      }}
    >
      <DialogContent size="wide">
        <DialogHeader>
          <DialogTitle>{t('dialog_title')}</DialogTitle>
          <DialogDescription>
            {run ? t('context_run', { period: run.period, from: formatDate(run.from), to: formatDate(run.to) }) : t('context_page')}
          </DialogDescription>
        </DialogHeader>

        {!file ? (
          <FileDropzone onFile={pick} label={t('drop_label')}>
            <div className="flex flex-col items-center gap-2 px-6 py-10 text-center text-[13px]">
              <DocumentArrowUpIcon className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
              <p>{t('drop')}</p>
              <p className="max-w-md text-xs text-muted-foreground">{t('drop_hint')}</p>
            </div>
          </FileDropzone>
        ) : (
          <div className="space-y-5">
            <div className="flex items-center gap-3 rounded-lg bg-control p-3 shadow-raised">
              <DocumentTextIcon className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p data-ph-mask="" className="truncate font-medium text-strong">
                  {file.name}
                </p>
                {preview && plan && (
                  <p className="text-xs text-muted-foreground">
                    {fileMeta(preview, plan, t)}
                  </p>
                )}
              </div>
              <Button variant="ghost" onClick={reset} disabled={busy === 'commit'}>
                {t('change_file')}
              </Button>
            </div>

            {busy === 'preview' && !preview && (
              <div className="space-y-2" role="status" aria-label={t('reading')}>
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-4 w-1/2" />
              </div>
            )}

            {error && <Sentence tone="error">{error}</Sentence>}

            {plan && preview && (
              <>
                {run && plan.window && (plan.window.from < run.from || plan.window.to > run.to) && (
                  <Sentence tone="warning">
                    {t('outside_window', { from: formatDate(plan.window.from), to: formatDate(plan.window.to) })}
                  </Sentence>
                )}
                <Contents codes={plan.codes} t={t} />
                <Codes
                  codes={plan.codes.filter((c) => c.route === 'pay')}
                  payTypes={payTypes}
                  decisions={decisions}
                  onDecide={decide}
                  t={t}
                  tLine={tLine}
                />
                <People
                  people={plan.people}
                  employees={employees.map((e) => ({ id: e.id, name: `${e.first_name} ${e.last_name}`.trim(), number: e.employee_number ?? null }))}
                  decisions={decisions}
                  onDecide={decide}
                  t={t}
                />
                <Blocking plan={plan} t={t} />
                {preview.refusal?.message && <Sentence tone="warning">{preview.refusal.message}</Sentence>}
                <DatesToCheck plan={plan} employeeName={employeeName} t={t} />
                {blocking.length === 0 && !preview.refusal && (
                  <PerEmployee preview={preview} employeeName={employeeName} t={t} />
                )}
                <LeftOut plan={plan} t={t} />
              </>
            )}
          </div>
        )}

        <DialogFooter>
          <DialogConsequence>
            {plan
              ? blocking.length > 0
                ? t('blocking_consequence', { count: blocking.length })
                : preview?.refusal
                  ? null
                  : t('confirm_consequence', { count: savedRows })
              : null}
          </DialogConsequence>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy === 'commit'}>
            {t('cancel')}
          </Button>
          <Button onClick={() => void commit()} disabled={!ready} loading={busy === 'commit'}>
            {t('commit', { count: savedRows })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

type T = ReturnType<typeof useTranslations<'pay_import'>>

function fileMeta(preview: PayImportPreviewData, plan: PayImportPreviewData['plan'], t: T): string {
  const kind =
    preview.file.format === 'paxml'
      ? t('meta_paxml', { version: preview.file.version ?? '', program: preview.file.program ?? plan.source })
      : t('meta_csv')
  const span = plan.window ? ` · ${t('meta_span', { from: formatDate(plan.window.from), to: formatDate(plan.window.to) })}` : ''
  return `${kind}${span} · ${t('meta_transactions', { count: preview.file.transactions })}`
}

function Sentence({ tone, children }: { tone: 'warning' | 'error'; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 text-[13px]">
      <StatusGlyph tone={tone} className="mt-0.5" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <p className="pb-1.5 text-xs font-medium text-muted-foreground">{children}</p>
}

/** Where the file's codes go, one row per route. */
function Contents({ codes, t }: { codes: PlanCode[]; t: T }) {
  const groups = new Map<string, { label: string; codes: string[]; rows: number }>()
  for (const code of codes) {
    const label =
      code.route === 'absence'
        ? t('route_absence', { type: t(`absence_${code.absence_type}`) })
        : t(`route_${code.route}`)
    const group = groups.get(label) ?? { label, codes: [], rows: 0 }
    group.codes.push(code.code)
    group.rows += code.rows
    groups.set(label, group)
  }
  return (
    <section>
      <SectionLabel>{t('section_contents')}</SectionLabel>
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr>
            <th className={cn(VTH_CLASS, 'w-[40%]')}>{t('col_in_file')}</th>
            <th className={VTH_CLASS}>{t('col_becomes')}</th>
            <th className={cn(VTH_CLASS, 'text-right')}>{t('col_rows')}</th>
          </tr>
        </thead>
        <tbody>
          {[...groups.values()].map((group) => (
            <tr key={group.label}>
              <td className={cn(VTD_CLASS, 'font-mono text-xs text-muted-foreground')}>{group.codes.join(' ')}</td>
              <td className={VTD_CLASS}>{group.label}</td>
              <td className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums')}>{group.rows}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

/** The pay codes: how each found its pay type, and a choice for those that need one. */
function Codes({
  codes,
  payTypes,
  decisions,
  onDecide,
  t,
  tLine,
}: {
  codes: PlanCode[]
  payTypes: SalaryPayType[]
  decisions: PayImportDecisionsState
  onDecide: (next: PayImportDecisionsState) => void
  t: T
  tLine: ReturnType<typeof useTranslations<'salary_run_employee'>>
}) {
  if (codes.length === 0) return null
  const open = codes.filter((c) => c.resolution?.kind === 'unresolved').length
  const byId = new Map(payTypes.map((p) => [p.id, p]))
  const setCode = (key: string, decision: CodeDecision | null) => {
    const next = { ...decisions.codes }
    if (decision) next[key] = decision
    else delete next[key]
    onDecide({ ...decisions, codes: next })
  }
  return (
    <section>
      <SectionLabel>{open > 0 ? t('section_codes_open', { count: open }) : t('section_codes')}</SectionLabel>
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr>
            <th className={cn(VTH_CLASS, 'w-[34%]')}>{t('col_code')}</th>
            <th className={cn(VTH_CLASS, 'w-[10%] text-right')}>{t('col_rows')}</th>
            <th className={VTH_CLASS}>{t('col_pay_type')}</th>
          </tr>
        </thead>
        <tbody>
          {codes.map((code) => {
            const r = code.resolution!
            const decision = decisions.codes[code.key]
            const automatic = (r.kind === 'saved' || r.kind === 'same_code' || (r.kind === 'skip' && r.by === 'saved')) && !decision
            const value = decision
              ? 'skip' in decision
                ? SKIP
                : 'create' in decision
                  ? CREATE
                  : decision.pay_type_id
              : ''
            return (
              <tr key={code.key}>
                <td className={VTD_CLASS}>
                  <span className="font-mono text-xs text-muted-foreground">{code.code}</span> {code.name ?? ''}
                </td>
                <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{code.rows}</td>
                <td className={cn(VTD_CLASS, 'pr-0')}>
                  {automatic ? (
                    <span>
                      {r.kind === 'skip' ? (
                        t('res_skip_saved')
                      ) : (
                        <>
                          <span className="font-mono text-xs text-muted-foreground">{byId.get(r.pay_type_id)?.code ?? ''}</span>{' '}
                          {byId.get(r.pay_type_id)?.name ?? ''}
                          <span className="text-muted-foreground"> · {t(r.kind === 'saved' ? 'res_saved' : 'res_same_code')}</span>
                        </>
                      )}
                    </span>
                  ) : (
                    <div className="space-y-2">
                      <Select
                        value={value}
                        onValueChange={(v) =>
                          setCode(
                            code.key,
                            v === SKIP
                              ? { skip: true }
                              : v === CREATE
                                ? { create: { code: payTypeCodeFrom(code.code), name: code.name ?? code.code, item_type: 'other' } }
                                : { pay_type_id: v },
                          )
                        }
                      >
                        <SelectTrigger className="w-60" aria-label={t('choose_pay_type_for', { code: code.code })}>
                          <SelectValue placeholder={t('choose_pay_type')} />
                        </SelectTrigger>
                        <SelectContent>
                          {payTypes.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.code} {p.name}
                            </SelectItem>
                          ))}
                          {payTypes.length > 0 && <SelectSeparator />}
                          <SelectItem value={CREATE}>{t('option_new', { code: payTypeCodeFrom(code.code) })}</SelectItem>
                          <SelectItem value={SKIP}>{t('option_skip')}</SelectItem>
                        </SelectContent>
                      </Select>
                      {decision && 'create' in decision && (
                        <NewPayType
                          value={decision.create}
                          onChange={(create) => setCode(code.key, { create })}
                          t={t}
                          tLine={tLine}
                        />
                      )}
                    </div>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </section>
  )
}

/** The fields of a pay type made from a file code. Sent with the choice; previewed again when a field is left. */
function NewPayType({
  value,
  onChange,
  t,
  tLine,
}: {
  value: { code: string; name: string; item_type: string; default_unit_price?: number | null }
  onChange: (next: { code: string; name: string; item_type: string; default_unit_price?: number | null }) => void
  t: T
  tLine: ReturnType<typeof useTranslations<'salary_run_employee'>>
}) {
  const [draft, setDraft] = useState({ ...value, price: value.default_unit_price == null ? '' : String(value.default_unit_price) })
  const commit = (patch: Partial<typeof draft>) => {
    const next = { ...draft, ...patch }
    setDraft(next)
    onChange({ code: next.code.trim(), name: next.name.trim(), item_type: next.item_type, default_unit_price: parseAmountInput(next.price) })
  }
  return (
    <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-2 gap-y-2 [&>*]:min-w-0">
      <label className="space-y-1">
        <span className="text-xs font-medium text-muted-foreground">{t('new_code')}</span>
        <Input value={draft.code} onChange={(e) => setDraft({ ...draft, code: e.target.value })} onBlur={() => commit({})} />
      </label>
      <label className="space-y-1">
        <span className="text-xs font-medium text-muted-foreground">{t('new_name')}</span>
        <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} onBlur={() => commit({})} />
      </label>
      <label className="space-y-1">
        <span className="text-xs font-medium text-muted-foreground">{t('new_price')}</span>
        <Input
          inputMode="decimal"
          className="tabular-nums"
          value={draft.price}
          onChange={(e) => setDraft({ ...draft, price: e.target.value })}
          onBlur={() => commit({})}
        />
      </label>
      <div className="space-y-1">
        <span className="text-xs font-medium text-muted-foreground">{t('new_type')}</span>
        <Select value={draft.item_type} onValueChange={(v) => commit({ item_type: v })}>
          <SelectTrigger aria-label={t('new_type')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {NEW_PAY_TYPE_ITEM_TYPES.map((type) => (
              <SelectItem key={type} value={type}>
                {tLine(`li_${type}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}

/** People the file names: how many were found, and a choice for each that was not. */
function People({
  people,
  employees,
  decisions,
  onDecide,
  t,
}: {
  people: PlanPerson[]
  employees: Array<{ id: string; name: string; number: string | null }>
  decisions: PayImportDecisionsState
  onDecide: (next: PayImportDecisionsState) => void
  t: T
}) {
  if (people.length === 0) return null
  const found = people.filter((p) => p.matched_by === 'number').length
  const others = people.filter((p) => p.matched_by !== 'number')
  return (
    <section>
      <SectionLabel>{t('section_people')}</SectionLabel>
      <p className="text-[13px] text-muted-foreground">{t('people_found', { found, total: people.length })}</p>
      {others.length > 0 && (
        <table className="mt-2 w-full border-collapse text-sm">
          <tbody>
            {others.map((person) => {
              const decision = decisions.employees[person.number]
              const value = decision ? ('skip' in decision ? SKIP : decision.employee_id) : ''
              return (
                <tr key={person.number}>
                  <td className={VTD_CLASS}>
                    {t('person', { number: person.number })}
                    {person.file_name ? `, ${person.file_name}` : ''}
                    <span className="text-muted-foreground"> · {t('rows', { count: person.rows })}</span>
                  </td>
                  <td className={cn(VTD_CLASS, 'w-64 pr-0')}>
                    <Select
                      value={value}
                      onValueChange={(v) =>
                        onDecide({
                          ...decisions,
                          employees: {
                            ...decisions.employees,
                            [person.number]: v === SKIP ? { skip: true } : { employee_id: v, save_number: true },
                          },
                        })
                      }
                    >
                      <SelectTrigger className="w-60" aria-label={t('choose_employee_for', { number: person.number })}>
                        <SelectValue placeholder={t('choose_employee')} />
                      </SelectTrigger>
                      <SelectContent>
                        {employees.map((e) => (
                          <SelectItem key={e.id} value={e.id}>
                            {e.name}
                            {e.number ? ` (${e.number})` : ''}
                          </SelectItem>
                        ))}
                        <SelectSeparator />
                        <SelectItem value={SKIP}>{t('option_skip')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </section>
  )
}

/** What the import refuses until it is settled, one sentence each. */
function Blocking({ plan, t }: { plan: PayImportPreviewData['plan']; t: T }) {
  const sentences = plan.blocking.flatMap((b) => {
    if (b.reason === 'premium_twice') return [t(b.kind === 'ob' ? 'premium_twice_ob' : 'premium_twice_overtime', { code: b.code })]
    if (b.reason === 'pay_type_unusable') return [t('pay_type_unusable', { code: b.code })]
    if (b.reason === 'price_missing') return [t('price_missing', { code: b.code })]
    return []
  })
  if (sentences.length === 0) return null
  return (
    <div className="space-y-2">
      {sentences.map((sentence) => (
        <Sentence key={sentence} tone="warning">
          {sentence}
        </Sentence>
      ))}
    </div>
  )
}

/** Days whose shifts got their date from the order of the rows, with the first one as it was read. */
function DatesToCheck({
  plan,
  employeeName,
  t,
}: {
  plan: PayImportPreviewData['plan']
  employeeName: (id: string | null) => string
  t: T
}) {
  const [day] = plan.dates_to_check
  if (!day) return null
  const shifts = day.read_as.map((s) => `${formatDate(s.date)} ${s.start_time.slice(0, 5)}-${s.end_time.slice(0, 5)}`)
  return (
    <Sentence tone="warning">
      {t('dates_to_check', { count: plan.dates_to_check.length, first: `${employeeName(day.employee_id)} ${shifts.join(', ')}` })}
    </Sentence>
  )
}

/** The rows per employee once nothing is left to choose. */
function PerEmployee({
  preview,
  employeeName,
  t,
}: {
  preview: PayImportPreviewData
  employeeName: (id: string | null) => string
  t: T
}) {
  const plan = preview.plan
  const rows = new Map<string, { hours: number; absence: number; inputs: number; amount: number | null }>()
  const row = (id: string) => {
    const r = rows.get(id) ?? { hours: 0, absence: 0, inputs: 0, amount: preview.amounts[id] ?? null }
    rows.set(id, r)
    return r
  }
  for (const e of plan.worked) row(e.employee_id).hours = roundOre(row(e.employee_id).hours + e.days.reduce((n, d) => roundOre(n + d.hours), 0))
  for (const g of plan.absence) row(g.employee_id).absence += rangeDays(g.from, g.to, g.include_weekends)
  for (const p of plan.pay_inputs) if (p.employee_id) row(p.employee_id).inputs += 1
  if (rows.size === 0) return null
  const total = [...rows.values()].reduce(
    (sum, r) => ({ hours: roundOre(sum.hours + r.hours), inputs: sum.inputs + r.inputs, amount: roundOre(sum.amount + (r.amount ?? 0)) }),
    { hours: 0, inputs: 0, amount: 0 },
  )
  return (
    <section>
      <SectionLabel>{t('section_per_employee')}</SectionLabel>
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr>
            <th className={cn(VTH_CLASS, 'w-[34%]')}>{t('col_employee')}</th>
            <th className={cn(VTH_CLASS, 'text-right')}>{t('col_hours')}</th>
            <th className={cn(VTH_CLASS, 'text-right')}>{t('col_absence')}</th>
            <th className={cn(VTH_CLASS, 'text-right')}>{t('col_inputs')}</th>
            <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('col_amount')}</th>
          </tr>
        </thead>
        <tbody>
          {[...rows].map(([id, r]) => (
            <tr key={id}>
              <td className={VTD_CLASS}>{employeeName(id)}</td>
              <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{r.hours > 0 ? formatRowAmount(r.hours) : ''}</td>
              <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{r.absence > 0 ? t('absence_days', { count: r.absence }) : ''}</td>
              <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{r.inputs > 0 ? r.inputs : ''}</td>
              <td className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums')}>{r.amount !== null && r.amount !== 0 ? formatRowAmount(r.amount) : ''}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td className={TOTAL_TD_CLASS}>{t('total')}</td>
            <td className={cn(TOTAL_TD_CLASS, 'text-right')}>{total.hours > 0 ? formatRowAmount(total.hours) : ''}</td>
            <td className={cn(TOTAL_TD_CLASS, 'text-right')}>{plan.totals.absence_days > 0 ? t('absence_days', { count: plan.totals.absence_days }) : ''}</td>
            <td className={cn(TOTAL_TD_CLASS, 'text-right')}>{total.inputs > 0 ? total.inputs : ''}</td>
            <td className={cn(TOTAL_TD_CLASS, 'pr-0 text-right')}>{total.amount !== 0 ? formatRowAmount(total.amount) : ''}</td>
          </tr>
        </tfoot>
      </table>
      <p className="pt-2 text-xs text-muted-foreground">{t('fact_replaces', { source: plan.source })}</p>
    </section>
  )
}

/** What is read and left out, once per reason. */
function LeftOut({ plan, t }: { plan: PayImportPreviewData['plan']; t: T }) {
  const counts = new Map<string, number>()
  for (const l of plan.left_out) counts.set(l.reason, (counts.get(l.reason) ?? 0) + l.rows)
  const problems = plan.problems.length
  if (counts.size === 0 && problems === 0) return null
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      {[...counts].map(([reason, count]) => (
        <p key={reason}>{t(`left_${reason}`, { count })}</p>
      ))}
      {problems > 0 && <p>{t('left_problems', { count: problems, first: plan.problems[0].message })}</p>}
    </div>
  )
}
