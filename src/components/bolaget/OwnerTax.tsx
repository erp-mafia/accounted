'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { BolagetHeader } from './BolagetHeader'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { Dialog, DialogContent, DialogFailure, DialogFooter, DialogHeader, DialogTitle, useDialogFailure } from '@/components/ui/dialog'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { PlusIcon } from '@/components/icons'
import { ContextPicker } from '@/components/common/ContextPicker'
import { NAME_LINK_CLASS, PREVIEW_LABEL_CLASS, ROW_ACTIONS_TD } from './register-table'
import { SettingsSelect } from '@/components/settings/SettingsRows'
import { useToast } from '@/components/ui/use-toast'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { cn, formatCurrency, formatDate, formatRowAmount } from '@/lib/utils'
import { parseAmountInput, parseDecimalInput } from '@/lib/money'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { DEFAULT_LOAN_ACCOUNTS, LOAN_EXCEPTIONS, LOAN_RELATIONS, type LoanDirection } from '@/lib/bolaget/owner-tax/types'
import type { K10OwnerView, K10YearView } from '@/lib/bolaget/owner-tax/k10'
import type { OwnerLoanView, OwnerLoansView, SpecialListRow } from '@/lib/bolaget/owner-tax/loans-view'
import type { Ku20Status } from '@/lib/bolaget/owner-tax/ku20'
import type { RegisterParty } from '@/lib/bolaget/types'
import type { BoardLoansNote } from '@/lib/bolaget/owner-tax/arl-note'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { ownerTaxOpeningYear } from '@/lib/bolaget/capital/filing-year'
import { filingGapList, filingGaps, KU20_ANSWERED_UNDER_KAPITAL, KU20_GAP_KEYS, KU20_PARTICULARS_CODES } from './filing-gaps'
import { KuWithdrawals } from './KuWithdrawals'
import { PersonDetailsDialog } from './PersonDetailsDialog'

type FormState = Record<string, string>
type Preview = Record<string, unknown>

interface PageData {
  year: number
  k10: K10YearView
  loans: OwnerLoansView
  special_list: SpecialListRow[]
  ku20: Ku20Status
  /** Each KU20 recipient's name, identity and address, for an owner or admin (empty for others). */
  ku20_people?: RegisterParty[]
  board_note: BoardLoansNote
  can_download_ku20: boolean
  /** An owner or admin: the K10 SRU file carries the owner's personnummer. */
  can_download_k10_sru: boolean
}

interface Person {
  party_id: string
  name: string
  kind: 'person' | 'company'
}

const NEW_PARTY = '__new'

/** An amount field: '' is null (cleared), anything else must parse. */
function amountOrNull(value: string): number | null | undefined {
  if (value.trim() === '') return null
  const n = parseAmountInput(value)
  return n === null ? undefined : n
}

/** The new-loan form as POST /api/bolaget/owner-tax/loans takes it. */
export function loanBody(form: FormState): Record<string, unknown> {
  const body: Record<string, unknown> = {
    direction: form.direction,
    kind: form.kind,
    relation: form.relation,
    principal: parseAmountInput(form.principal),
    start_date: form.start_date,
  }
  if (form.party && form.party !== NEW_PARTY) body.party_id = form.party
  else {
    body.party_name = form.name.trim()
    body.party_kind = form.party_kind
    if (form.party_kind === 'company' && form.org_number.trim()) body.party_org_number = form.org_number.trim()
  }
  if (form.relation === 'related_person' || form.relation === 'controlled_entity') body.related_to_party_id = form.related_to || null
  if (form.relation_detail.trim()) body.relation_detail = form.relation_detail.trim()
  if (form.kind === 'loan' && form.account.trim()) body.account = form.account.trim()
  if (form.interest_rate.trim()) body.interest_rate = parseDecimalInput(form.interest_rate)
  if (form.maturity_date) body.maturity_date = form.maturity_date
  if (form.terms.trim()) body.terms = form.terms.trim()
  if (form.exception !== 'none') body.exception = form.exception
  if (form.exception_note.trim()) body.exception_note = form.exception_note.trim()
  return body
}

/**
 * Ägarskatt och närstående: the K10 underlag per delägare and inkomstår,
 * the owner loan register with the låneförbud check and the ledger
 * reconciliation, the 21:10 special list, the ÅRL 5:18 note and KU20.
 * Nothing here books; every write is previewed first (design convention 10).
 */
export function OwnerTax() {
  const t = useTranslations('bolaget_owner_tax')
  const tCommon = useTranslations('common')
  const tNav = useTranslations('nav')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite } = useCanWrite()

  const [year, setYear] = useState<number>(() => ownerTaxOpeningYear(todayIsoStockholm()))
  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<PageData | null>(null)
  // The page could not be read. The year the data on screen belongs to
  // tells a failed refresh (keep it, one line above) from a failed year
  // change (another year's figures must not stand in for this one's).
  const [loadFailed, setLoadFailed] = useState(false)
  const [dataYear, setDataYear] = useState<number | null>(null)
  const [people, setPeople] = useState<Person[]>([])
  // The parties an entry of the aktiebok names: a changed name of theirs is noted there.
  const [aktiebokParties, setAktiebokParties] = useState<ReadonlySet<string>>(new Set())
  // The KU20 recipient whose particulars are being completed: any lender, in the aktiebok or not.
  const [ku20Person, setKu20Person] = useState<RegisterParty | null>(null)
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<Preview | null>(null)

  const [owner, setOwner] = useState<K10OwnerView | null>(null)
  const [inputs, setInputs] = useState<{ owner: K10OwnerView; form: FormState } | null>(null)
  const [loanForm, setLoanForm] = useState<FormState | null>(null)
  const [loanEdit, setLoanEdit] = useState<{ loan: OwnerLoanView; form: FormState } | null>(null)
  const [interest, setInterest] = useState<{ loan: OwnerLoanView; form: FormState } | null>(null)

  // A refused save is said in the open dialog's footer (the shared footer()),
  // never in a toast; it resets as a dialog opens or closes.
  const [dialogFailure, setDialogFailure] = useDialogFailure(Boolean(inputs || loanForm || loanEdit || interest))
  const fail = useCallback(
    (title: string, body: unknown) => setDialogFailure(`${title}: ${getErrorMessage(body, { locale, fallback: title })}`),
    [locale, setDialogFailure],
  )

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [res, register] = await Promise.all([fetch(`/api/bolaget/owner-tax?year=${year}`), fetch('/api/bolaget/share-register')])
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setLoadFailed(true)
        return
      }
      setData(body.data as PageData)
      setDataYear(year)
      setLoadFailed(false)
      const reg = await register.json().catch(() => ({}))
      if (register.ok) {
        setPeople(((reg.data?.people ?? []) as Person[]).map((p) => ({ party_id: p.party_id, name: p.name, kind: p.kind })))
        const entries = (reg.data?.events ?? []) as Array<{ from_party_id: string | null; to_party_id: string | null; counterparty_party_id: string | null }>
        setAktiebokParties(new Set(entries.flatMap((e) => [e.from_party_id, e.to_party_id, e.counterparty_party_id]).filter((id): id is string => Boolean(id))))
      }
    } catch {
      setLoadFailed(true)
    } finally {
      setLoading(false)
    }
  }, [year])

  useEffect(() => {
    void load()
  }, [load])

  const years = useMemo(() => {
    const now = Number(todayIsoStockholm().slice(0, 4))
    return [...new Set([now + 1, now, now - 1, now - 2, ...(data?.k10.supported_years ?? []), year])].sort((a, b) => b - a)
  }, [data, year])

  /** Send a write: a dry run first (the preview), the real request when the preview is confirmed. */
  const send = useCallback(
    async (url: string, method: string, body: Record<string, unknown>, dryRun: boolean): Promise<Preview | null> => {
      setBusy(true)
      setDialogFailure(null)
      try {
        const res = await fetch(dryRun ? `${url}?dry_run=true` : url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) {
          fail(t('save_failed'), json)
          return null
        }
        return (json.data ?? {}) as Preview
      } finally {
        setBusy(false)
      }
    },
    [fail, setDialogFailure, t],
  )

  const warningsOf = (p: Preview | null): string[] => (Array.isArray(p?.warnings) ? (p!.warnings as unknown[]).filter((w): w is string => typeof w === 'string') : [])

  function previewBlock() {
    if (!preview) return null
    const ban = (preview.loan_ban ?? null) as { status?: string } | null
    return (
      <section className="space-y-2 text-[13px]">
        <h3 className={PREVIEW_LABEL_CLASS}>{t('preview_heading')}</h3>
        {ban?.status ? <p>{t(`ban_${ban.status}` as 'ban_prohibited')}</p> : null}
        {warningsOf(preview).map((w) => (
          <AttnLine key={w}>{w}</AttnLine>
        ))}
        {warningsOf(preview).length === 0 && !ban?.status ? <p className="text-muted-foreground">{t('preview_ok')}</p> : null}
      </section>
    )
  }

  function footer(onCancel: () => void, onPreview: () => void, onConfirm: () => void, confirmLabel: string) {
    return (
      <DialogFooter>
        {dialogFailure && <DialogFailure>{dialogFailure}</DialogFailure>}
        <Button variant="ghost" onClick={onCancel}>
          {t('cancel')}
        </Button>
        {preview ? (
          <Button loading={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        ) : (
          <Button loading={busy} onClick={onPreview}>
            {t('preview_action')}
          </Button>
        )}
      </DialogFooter>
    )
  }

  // ── K10 inputs ─────────────────────────────────────────────────────

  function openInputs(o: K10OwnerView) {
    setPreview(null)
    setOwner(null)
    const n = (v: number | null) => (v === null ? '' : String(v))
    setInputs({
      owner: o,
      form: {
        saved_dividend_space: String(o.inputs.saved_dividend_space || ''),
        cost_basis_override: n(o.inputs.cost_basis_override),
        payroll_base_override: n(o.inputs.payroll_base_override),
        own_pay_override: n(o.inputs.own_pay_override),
        other_holdings: o.inputs.other_holdings_pct !== null || !o.inputs.uses_basic_amount ? 'yes' : 'no',
        other_holdings_pct: o.inputs.other_holdings_pct === null ? '' : String(o.inputs.other_holdings_pct),
        spouse_party_id: o.spouse?.party_id ?? o.inputs.spouse_party_id ?? '',
        qualified: o.inputs.qualified === null ? '' : o.inputs.qualified ? 'yes' : 'no',
        note: o.inputs.note ?? '',
      },
    })
  }

  function inputsBody(form: FormState): Record<string, unknown> | null {
    const fields = ['cost_basis_override', 'payroll_base_override', 'own_pay_override'] as const
    const body: Record<string, unknown> = {
      spouse_party_id: form.spouse_party_id || null,
      qualified: form.qualified === 'yes' ? true : form.qualified === 'no' ? false : null,
      note: form.note.trim() || null,
    }
    if (form.other_holdings === 'yes') {
      const pct = parseDecimalInput(form.other_holdings_pct)
      if (pct === null || pct <= 0 || pct > 10_000) return null
      body.other_holdings_pct = pct
    } else {
      body.other_holdings_pct = null
    }
    const saved = amountOrNull(form.saved_dividend_space)
    if (saved === undefined) return null
    body.saved_dividend_space = saved ?? 0
    for (const f of fields) {
      const v = amountOrNull(form[f])
      if (v === undefined) return null
      body[f] = v
    }
    return body
  }

  async function submitInputs(dryRun: boolean) {
    if (!inputs) return
    const body = inputsBody(inputs.form)
    if (!body) return fail(t('save_failed'), { error: { message: t('amount_invalid') } })
    const result = await send(`/api/bolaget/owner-tax/k10/${year}/owners/${inputs.owner.party_id}`, 'PUT', body, dryRun)
    if (!result) return
    if (dryRun) return setPreview(result)
    setInputs(null)
    setPreview(null)
    toast({ title: t('inputs_saved') })
    void load()
  }

  // ── Loans ──────────────────────────────────────────────────────────

  function openLoan(direction: LoanDirection) {
    setPreview(null)
    setLoanForm({
      party: people[0]?.party_id ?? NEW_PARTY,
      name: '',
      party_kind: 'person',
      org_number: '',
      direction,
      kind: 'loan',
      relation: 'none',
      related_to: '',
      relation_detail: '',
      account: DEFAULT_LOAN_ACCOUNTS[direction].short,
      principal: '',
      interest_rate: '',
      start_date: todayIsoStockholm(),
      maturity_date: '',
      terms: '',
      exception: 'none',
      exception_note: '',
    })
  }

  async function submitLoan(dryRun: boolean) {
    if (!loanForm) return
    const body = loanBody(loanForm)
    if (body.principal === null) return fail(t('save_failed'), { error: { message: t('amount_invalid') } })
    const result = await send('/api/bolaget/owner-tax/loans', 'POST', body, dryRun)
    if (!result) return
    if (dryRun) return setPreview(result)
    setLoanForm(null)
    setPreview(null)
    toast({ title: t('loan_saved') })
    void load()
  }

  function openEdit(loan: OwnerLoanView) {
    setPreview(null)
    setLoanEdit({
      loan,
      form: {
        outstanding: String(loan.outstanding),
        interest_rate: loan.interest_rate === null ? '' : String(loan.interest_rate),
        terms: loan.terms ?? '',
        exception: loan.exception,
        exception_note: loan.exception_note ?? '',
        status: loan.status,
        repaid_on: loan.repaid_on ?? '',
      },
    })
  }

  async function submitEdit(dryRun: boolean) {
    if (!loanEdit) return
    const f = loanEdit.form
    const outstanding = parseAmountInput(f.outstanding)
    if (outstanding === null) return fail(t('save_failed'), { error: { message: t('amount_invalid') } })
    const body: Record<string, unknown> = {
      outstanding,
      interest_rate: f.interest_rate.trim() ? parseDecimalInput(f.interest_rate) : null,
      terms: f.terms.trim() || null,
      exception: f.exception,
      exception_note: f.exception_note.trim() || null,
      status: f.status,
    }
    if (f.status === 'repaid') body.repaid_on = f.repaid_on || null
    const result = await send(`/api/bolaget/owner-tax/loans/${loanEdit.loan.owner_loan_id}`, 'PATCH', body, dryRun)
    if (!result) return
    if (dryRun) return setPreview(result)
    setLoanEdit(null)
    setPreview(null)
    toast({ title: t('loan_saved') })
    void load()
  }

  function openInterest(loan: OwnerLoanView) {
    setPreview(null)
    const current = loan.interest.find((i) => i.income_year === year)
    setInterest({ loan, form: { income_year: String(year), interest_amount: current ? String(current.interest_amount) : '', tax_withheld: current ? String(current.tax_withheld) : '' } })
  }

  async function submitInterest(dryRun: boolean) {
    if (!interest) return
    const amount = parseAmountInput(interest.form.interest_amount)
    const tax = interest.form.tax_withheld.trim() ? parseAmountInput(interest.form.tax_withheld) : 0
    if (amount === null || tax === null) return fail(t('save_failed'), { error: { message: t('amount_invalid') } })
    const body = { income_year: Number(interest.form.income_year), interest_amount: amount, tax_withheld: tax }
    const result = await send(`/api/bolaget/owner-tax/loans/${interest.loan.owner_loan_id}/interest`, 'POST', body, dryRun)
    if (!result) return
    if (dryRun) return setPreview(result)
    setInterest(null)
    setPreview(null)
    toast({ title: t('interest_saved') })
    void load()
  }

  /** What keeps the KU20 file from being made, or what to check before it is filed, as one sentence (convention 6). */
  function ku20Attention(status: Ku20Status): string {
    const blocking = filingGaps(status.blockers, KU20_GAP_KEYS, status.income_year)
    const gaps = [...blocking, ...filingGaps(status.warnings, KU20_GAP_KEYS, status.income_year)]
    return t(blocking.length > 0 ? 'ku20_blocked' : 'ku20_check', { list: filingGapList(gaps, (key, values) => t(key, values), locale) })
  }

  // ── Render ─────────────────────────────────────────────────────────

  const header = (
    <>
      <BolagetHeader
        title={tNav('v3_owner_tax')}
        help={t('help')}
        toolbarEnd={
          <ContextPicker
            ariaLabel={t('year')}
            triggerLabel={`${t('year')} ${year}`}
            items={years.map((y) => ({ id: String(y), label: String(y) }))}
            value={String(year)}
            onChange={(id) => setYear(Number(id))}
          />
        }
        action={
          canWrite ? (
            <Button onClick={() => openLoan('borrows')}>
              <PlusIcon className="h-4 w-4" />
              {t('new_loan')}
            </Button>
          ) : undefined
        }
      />
    </>
  )

  if (loading && !data) {
    return (
      <div className="space-y-8">
        {header}
        <LateReveal className="space-y-8">
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-40 w-full" />
        </LateReveal>
      </div>
    )
  }
  if (loadFailed && (!data || dataYear !== year)) {
    return (
      <div className="space-y-8">
        {header}
        <LoadError title={t('load_failed')} onRetry={() => void load()} />
      </div>
    )
  }
  if (!data) return <div className="space-y-8">{header}</div>

  const { k10, loans, ku20 } = data
  // A KU20 recipient's particulars are completed from its row, whether or not the aktiebok names the lender.
  const ku20People = new Map((data.ku20_people ?? []).map((p) => [p.party_id, p]))
  // With no interest to report and nothing filed to take back there is no KU20 to make: the page says so
  // calmly, and the gaps a file would have (fåmansföretag, contact person) are not raised for it.
  const ku20NothingToFile = ku20.recipients.length === 0 && !(ku20.withdrawals ?? []).some((w) => !w.never_filed)
  const ku20Gaps = ku20NothingToFile ? [] : [...ku20.blockers, ...ku20.warnings]
  const ku20MissingDetails = new Set(ku20.blockers.filter((b) => KU20_PARTICULARS_CODES.has(b.code)).map((b) => b.party_id))
  const openKu20Person = (r: { party_id: string; name: string }) =>
    setKu20Person(
      ku20People.get(r.party_id) ?? {
        party_id: r.party_id,
        name: r.name,
        kind: 'person',
        org_number: null,
        personnummer_masked: null,
        foreign_id_masked: null,
        birth_date: null,
        address: null,
        email: null,
      },
    )
  const field = (state: FormState, set: (s: FormState) => void, key: string, id: string) => ({
    id,
    value: state[key] ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => set({ ...state, [key]: e.target.value }),
  })
  // A dividend booked on 2898 without recipients, or only decided, counts 0 kr: the K10 PDF waits until it is entered or booked.
  const payoutsUnlinked = k10.unlinked_dividend_payouts.length > 0
  const pdfBlocked = payoutsUnlinked || k10.unbooked_dividends > 0
  const dirLabel = (l: OwnerLoanView) => (l.kind === 'security' ? t('kind_security') : l.direction === 'lends' ? t('direction_lends') : t('direction_borrows'))

  return (
    <div className="space-y-8">
      {header}

      {loadFailed && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void load() }}>{tCommon('refresh_failed')}</AttnLine>
      )}

      {/* K10 */}
      <section className="space-y-3">
        <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('k10_heading', { year: k10.income_year })}</h2>
        {!k10.supported ? (
          <EmptyState title={t('k10_unsupported_title')} description={k10.unsupported_reason_sv ?? ''} />
        ) : k10.not_applicable === 'aktiebok_missing' ? (
          <EmptyState
            title={t('k10_no_register_title')}
            description={t('k10_no_register_body', { year: k10.income_year })}
            actionLabel={t('k10_no_register_action')}
            actionHref="/bolaget/aktiebok"
          />
        ) : k10.not_applicable === 'not_famansforetag' ? (
          <EmptyState
            title={t('k10_not_famans_title', { year: k10.income_year })}
            description={k10.famansforetag.confirmed ? t('k10_not_famans_confirmed', { year: k10.income_year }) : t('k10_not_famans_derived', { year: k10.income_year })}
            {...(k10.famansforetag.confirmed ? {} : { actionLabel: t('k10_not_famans_action'), actionHref: '/bolaget/kapital' })}
          />
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              {k10.famansforetag.value ? t('famans_yes') : t('famans_no')} {k10.famansforetag.confirmed ? t('famans_confirmed') : t('famans_derived')}{' '}
              {t('payroll_line', { year: k10.payroll.year, amount: formatCurrency(k10.payroll.total), runs: k10.payroll.runs })}
              {(k10.payroll_ledger.salary_cost ?? 0) > 0 ? ` ${t('payroll_outside_line', { amount: formatCurrency(k10.payroll_ledger.salary_cost ?? 0) })}` : ''}
              {(k10.payroll_ledger.group_shares ?? 0) > 0 ? ` ${t('payroll_subsidiaries_line')}` : ''}
            </p>
            {payoutsUnlinked ? (
              <AttnLine action={{ label: t('k10_payouts_action'), href: '/bolaget/kapital' }}>
                {t('k10_payouts_unlinked', {
                  year: k10.income_year,
                  list: k10.unlinked_dividend_payouts.map((p) => `${p.voucher} ${formatDate(p.entry_date)} ${formatCurrency(p.amount)}`).join(', '),
                })}
              </AttnLine>
            ) : pdfBlocked ? (
              <AttnLine action={{ label: t('k10_dividends_unbooked_action'), href: '/bolaget/kapital' }}>
                {t('k10_dividends_unbooked', { year: k10.income_year, count: k10.unbooked_dividends })}
              </AttnLine>
            ) : null}
            {k10.owners.length === 0 ? (
              <EmptyState title={t('k10_empty_title')} description={t('k10_empty_body')} />
            ) : (
              <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
<table className="stagger-enter w-full border-collapse text-[13px]">
                <thead>
                  <tr>
                    <th className={TH_CLASS}>{t('col_owner')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('col_shares_start')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('col_limit')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('col_dividend')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('col_carried')}</th>
                    <th className={TH_CLASS} />
                  </tr>
                </thead>
                <tbody>
                  {k10.owners.map((o) => (
                    <tr key={o.party_id} className="group hover:bg-secondary/35">
                      <td className={TD_CLASS} data-ph-mask="">
                        <button type="button" className={NAME_LINK_CLASS} onClick={() => setOwner(o)}>
                          {o.name}
                        </button>
                        {o.warnings.length > 0 ? (
                          <Badge variant="warning" className="ml-2">
                            {t('check_badge')}
                          </Badge>
                        ) : null}
                      </td>
                      <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{o.shares_at_start.toLocaleString('sv-SE')}</td>
                      <td className={cn(TD_CLASS, 'text-right tabular-nums')}>
                        {o.result ? formatRowAmount(o.result.total_limit) : <span className="text-xs text-muted-foreground">{t('not_qualified_row')}</span>}
                      </td>
                      <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatRowAmount(o.result ? o.result.dividend : o.dividend_received)}</td>
                      <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatRowAmount(o.result ? o.result.saved_space_carried_forward : o.inputs.saved_dividend_space)}</td>
                      <td className={ROW_ACTIONS_TD}>
                        <span className="flex justify-end">
                          {canWrite ? (
                            <Button variant="row" onClick={() => openInputs(o)}>
                              {t('edit_inputs')}
                            </Button>
                          ) : null}
                          {pdfBlocked || o.qualified.value !== true ? null : (
                            <Button variant="row" asChild>
                              <a href={`/api/bolaget/owner-tax/k10/${k10.income_year}/owners/${o.party_id}/pdf`}>{t('pdf')}</a>
                            </Button>
                          )}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
</div>
            )}
            {k10.company_holders.length > 0 ? <p className="text-xs text-muted-foreground">{t('company_holders', { names: k10.company_holders.map((c) => c.name).join(', ') })}</p> : null}
          </>
        )}
      </section>

      {/* Owner loans */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('loans_heading')}</h2>
          {canWrite ? (
            <Button variant="ghost" onClick={() => openLoan('lends')}>
              <PlusIcon className="h-4 w-4" />
              {t('new_loan_lends')}
            </Button>
          ) : null}
        </div>
        {loans.flagged > 0 ? (
          <AttnLine>{t('flagged', { count: loans.flagged })}</AttnLine>
        ) : loans.ledger_flagged > 0 ? (
          <AttnLine>{t('ledger_flagged', { count: loans.ledger_flagged })}</AttnLine>
        ) : null}
        {loans.loans.length === 0 ? (
          <EmptyState title={t('loans_empty_title')} description={t('loans_empty_body')} />
        ) : (
          <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
<table className="stagger-enter w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={TH_CLASS}>{t('col_counterparty')}</th>
                <th className={TH_CLASS}>{t('col_direction')}</th>
                <th className={TH_CLASS}>{t('col_account')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_outstanding')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_rate')}</th>
                <th className={TH_CLASS}>{t('col_start')}</th>
                <th className={TH_CLASS}>{t('col_status')}</th>
                <th className={TH_CLASS} />
              </tr>
            </thead>
            <tbody>
              {loans.loans.map((l) => (
                <tr key={l.owner_loan_id} className="group hover:bg-secondary/35">
                  <td className={TD_CLASS} data-ph-mask="">
                    {l.party.name}
                  </td>
                  <td className={cn(TD_CLASS, 'text-muted-foreground')}>{dirLabel(l)}</td>
                  <td className={cn(TD_CLASS, 'tabular-nums')}>{l.account ?? ''}</td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatRowAmount(l.kind === 'security' ? l.principal : l.outstanding)}</td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{l.interest_rate === null ? '' : `${l.interest_rate.toLocaleString('sv-SE')} %`}</td>
                  <td className={cn(TD_CLASS, 'date-figures')}>{formatDate(l.start_date)}</td>
                  <td className={TD_CLASS}>
                    {l.status === 'active' && l.loan_ban.status === 'prohibited' ? (
                      <Badge variant="warning">{t('ban_prohibited_chip')}</Badge>
                    ) : l.status === 'active' && l.loan_ban.special_list ? (
                      <Badge variant="outline">{t('special_list_chip')}</Badge>
                    ) : (
                      <span className="text-xs text-muted-foreground">{t(`status_${l.status}` as 'status_active')}</span>
                    )}
                  </td>
                  <td className={ROW_ACTIONS_TD}>
                    {canWrite && l.status !== 'cancelled' ? (
                      <span className="flex justify-end">
                        {l.kind === 'loan' ? (
                          <Button variant="row" onClick={() => openInterest(l)}>
                            {t('interest_action')}
                          </Button>
                        ) : null}
                        <Button variant="row" onClick={() => openEdit(l)}>
                          {t('edit_action')}
                        </Button>
                      </span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
</div>
        )}
        {loans.reconciliation.length > 0 ? (
          <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
<table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={TH_CLASS}>{t('col_account')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_register')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_ledger', { date: formatDate(loans.as_of) })}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_difference')}</th>
              </tr>
            </thead>
            <tbody>
              {loans.reconciliation.map((r) => (
                <tr key={r.account} className="hover:bg-secondary/35">
                  <td className={cn(TD_CLASS, 'tabular-nums')}>
                    {r.account}
                    {r.flag ? <span className="ml-2 text-xs text-muted-foreground">{t(`flag_${r.flag}`)}</span> : null}
                  </td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatRowAmount(r.register_amount)}</td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{r.ledger_amount === null ? t('ledger_unread') : formatRowAmount(r.ledger_amount)}</td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>
                    {r.matches === false ? <Badge variant="warning">{formatRowAmount(r.difference ?? 0)}</Badge> : <span className="text-xs text-muted-foreground">{r.matches ? t('matches') : ''}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
</div>
        ) : null}
        <p className="text-xs text-muted-foreground">
          {t('special_list_line', { year, count: data.special_list.length })}{' '}
          <a className={QUIET_LINK_CLASS} href={`/api/bolaget/owner-tax/special-list/${year}`}>
            {t('special_list_pdf')}
          </a>
        </p>
      </section>

      {/* ÅRL 5:18 note */}
      <section className="space-y-3">
        <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('note_heading', { date: formatDate(data.board_note.balance_date) })}</h2>
        {data.board_note.applicable ? (
          <div className="space-y-1 text-[13px]">
            <div className="font-medium">{data.board_note.heading_sv}</div>
            <p>{data.board_note.text_sv}</p>
          </div>
        ) : (
          <p className="text-[13px] text-muted-foreground">{t('note_none')}</p>
        )}
      </section>

      {/* KU20 */}
      <section className="space-y-3">
        <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('ku20_heading', { year: ku20.income_year })}</h2>
        {ku20.recipients.length === 0 ? (
          ku20Gaps.length === 0 && <p className="text-[13px] text-muted-foreground">{t('ku20_empty', { year: ku20.income_year })}</p>
        ) : (
          <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
<table className="stagger-enter w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={TH_CLASS}>{t('col_recipient')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_interest')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_tax')}</th>
                <th className={TH_CLASS}>{t('col_delagare')}</th>
                {data.can_download_ku20 && <th className={TH_CLASS} />}
              </tr>
            </thead>
            <tbody>
              {ku20.recipients.map((r) => (
                <tr key={r.party_id} className="group hover:bg-secondary/35">
                  <td className={TD_CLASS} data-ph-mask="">
                    {r.name}
                    {r.identity ? <span className="ml-2 text-muted-foreground tabular-nums">{r.identity}</span> : null}
                    {ku20MissingDetails.has(r.party_id) && (
                      <Badge variant="outline" className="ml-2">
                        {t('ku20_details_missing')}
                      </Badge>
                    )}
                  </td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatRowAmount(r.reported_interest)}</td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>
                    {r.expected_tax !== r.tax_withheld ? <Badge variant="warning">{formatRowAmount(r.reported_tax)}</Badge> : formatRowAmount(r.reported_tax)}
                  </td>
                  <td className={cn(TD_CLASS, 'text-muted-foreground')}>{r.delagare ? t('yes') : t('no')}</td>
                  {/* The one form for a person's particulars (PATCH /api/bolaget/people), the same as under Aktiebok. */}
                  {data.can_download_ku20 && (
                    <td className={ROW_ACTIONS_TD}>
                      <Button variant="row" onClick={() => openKu20Person(r)}>
                        {t('ku20_details')}
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
</div>
        )}
        <KuWithdrawals withdrawals={ku20.withdrawals ?? []} canAdmin={data.can_download_ku20} onChanged={() => void load()} />
        {ku20Gaps.length > 0 ? (
          <AttnLine
            action={ku20Gaps.some((b) => KU20_ANSWERED_UNDER_KAPITAL.has(b.code)) ? { label: tNav('v3_capital'), href: '/bolaget/kapital' } : undefined}
          >
            {ku20Attention(ku20)}
          </AttnLine>
        ) : null}
        {data.can_download_ku20 && ku20.ready ? (
          <Button variant="outline" asChild>
            <a href={`/api/bolaget/owner-tax/ku20/${ku20.income_year}/file`}>{t('ku20_download')}</a>
          </Button>
        ) : null}
        {/* SFL 34 kap. 3 §: each recipient is told by 31 January what the kontrolluppgift states. */}
        {canWrite && ku20.ready ? (
          <Button variant="outline" asChild>
            <a href={`/api/bolaget/owner-tax/ku20/${ku20.income_year}/statements`}>{t('ku20_statements_download')}</a>
          </Button>
        ) : null}
      </section>

      {/* One owner's K10 underlag. */}
      <Dialog open={Boolean(owner)} onOpenChange={(open) => (open ? null : setOwner(null))}>
        <DialogContent size="wide">
          <DialogHeader>
            <DialogTitle>{owner ? t('owner_title', { name: owner.name, year: k10.income_year }) : ''}</DialogTitle>
          </DialogHeader>
          {owner ? (
            <div className="space-y-3">
              {owner.warnings.map((w) => (
                <AttnLine key={w.code}>{w.message_sv}</AttnLine>
              ))}
              {owner.qualified.source === 'pay' ? <p className="text-xs text-muted-foreground">{t('qualified_from_pay', { year: k10.income_year - 1 })}</p> : null}
              {owner.result ? (
              <table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr>
                    <th className={TH_CLASS}>{t('col_line')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('col_amount')}</th>
                    <th className={TH_CLASS}>{t('col_source')}</th>
                  </tr>
                </thead>
                <tbody>
                  {owner.result.lines.map((l) => (
                    <tr key={l.key}>
                      <td className={TD_CLASS}>{l.label_sv}</td>
                      <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{l.unit === 'percent' ? `${l.amount.toLocaleString('sv-SE')} %` : formatRowAmount(l.amount)}</td>
                      <td className={cn(TD_CLASS, 'text-muted-foreground')}>{l.detail_sv}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              ) : (
                <p className="text-[13px]">{t('not_qualified_body')}</p>
              )}
              {owner.blankett ? (
                <div className="space-y-2">
                  <h3 className="text-[13px] font-medium text-strong">{t('blankett_heading', { blankett: owner.blankett.blankett })}</h3>
                  <table className="w-full border-collapse text-[13px]">
                    <thead>
                      <tr>
                        <th className={TH_CLASS}>{t('col_point')}</th>
                        <th className={TH_CLASS}>{t('col_field_code')}</th>
                        <th className={TH_CLASS}>{t('col_line')}</th>
                        <th className={cn(TH_CLASS, 'text-right')}>{t('col_amount')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {owner.blankett.fields.map((f) => (
                        <tr key={f.code}>
                          <td className={cn(TD_CLASS, 'tabular-nums')}>{f.point ?? ''}</td>
                          <td className={cn(TD_CLASS, 'tabular-nums text-muted-foreground')}>{f.code}</td>
                          <td className={TD_CLASS}>{f.label_sv}</td>
                          <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{f.value.toLocaleString('sv-SE')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {owner.blankett.owner_completes_sv.length > 0 ? (
                    <div className="space-y-1">
                      <p className="text-xs font-medium">{t('blankett_owner_completes')}</p>
                      {owner.blankett.owner_completes_sv.map((text) => (
                        <p key={text} className="text-xs text-muted-foreground">{text}</p>
                      ))}
                    </div>
                  ) : null}
                  {data.can_download_k10_sru ? (
                    <p className="text-xs text-muted-foreground">{t('sru_help', { year: k10.income_year, date: formatDate(owner.blankett.filoverforing_opens) })}</p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          <DialogFooter>
            {owner && canWrite ? (
              <Button variant="outline" onClick={() => openInputs(owner)}>
                {t('edit_inputs')}
              </Button>
            ) : null}
            {owner && !pdfBlocked && owner.qualified.value === true && owner.blankett && data.can_download_k10_sru ? (
              <Button variant="outline" asChild>
                <a href={`/api/bolaget/owner-tax/k10/${k10.income_year}/owners/${owner.party_id}/sru`}>{t('sru')}</a>
              </Button>
            ) : null}
            {owner && !pdfBlocked && owner.qualified.value === true ? (
              <Button asChild>
                <a href={`/api/bolaget/owner-tax/k10/${k10.income_year}/owners/${owner.party_id}/pdf`}>{t('pdf')}</a>
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* The owner's own K10 figures. */}
      <Dialog open={Boolean(inputs)} onOpenChange={(open) => (open ? null : setInputs(null))}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{inputs ? t('inputs_title', { name: inputs.owner.name, year: k10.income_year }) : ''}</DialogTitle>
          </DialogHeader>
          {inputs ? (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                {(['saved_dividend_space', 'cost_basis_override', 'payroll_base_override', 'own_pay_override'] as const).map((key) => (
                  <div key={key} className="space-y-1">
                    <Label htmlFor={`k10-${key}`}>{t(`field_${key}`)}</Label>
                    <Input {...field(inputs.form, (form) => { setPreview(null); setInputs({ ...inputs, form }) }, key, `k10-${key}`)} inputMode="decimal" className="tabular-nums" aria-describedby={`k10-${key}-help`} />
                    <p id={`k10-${key}-help`} className="text-xs text-muted-foreground">{t(`field_${key}_help`)}</p>
                  </div>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">{t('inputs_hint')}</p>
              <div className="space-y-1">
                <Label htmlFor="k10-qualified">{t('field_qualified')}</Label>
                <SettingsSelect
                  id="k10-qualified"
                  value={inputs.form.qualified}
                  onChange={(e) => {
                    setPreview(null)
                    setInputs({ ...inputs, form: { ...inputs.form, qualified: e.target.value } })
                  }}
                >
                  <option value="">{inputs.owner.qualified.source === 'pay' ? t('qualified_unanswered_pay') : t('qualified_unanswered')}</option>
                  <option value="yes">{t('qualified_yes')}</option>
                  <option value="no">{t('qualified_no')}</option>
                </SettingsSelect>
                <p className="text-xs text-muted-foreground">{t('qualified_rule', { year: k10.income_year, years: k10.income_year <= 2026 ? 5 : 4 })}</p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="k10-spouse">{t('field_spouse')}</Label>
                <SettingsSelect
                  id="k10-spouse"
                  value={inputs.form.spouse_party_id}
                  onChange={(e) => {
                    setPreview(null)
                    setInputs({ ...inputs, form: { ...inputs.form, spouse_party_id: e.target.value } })
                  }}
                >
                  <option value="">{t('spouse_none')}</option>
                  {k10.owners
                    .filter((o) => o.party_id !== inputs.owner.party_id && o.shares_at_start > 0)
                    .map((o) => (
                      <option key={o.party_id} value={o.party_id}>
                        {o.name}
                      </option>
                    ))}
                </SettingsSelect>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="k10-other">{t('field_other_holdings')}</Label>
                  <SettingsSelect
                    id="k10-other"
                    value={inputs.form.other_holdings}
                    onChange={(e) => {
                      setPreview(null)
                      setInputs({ ...inputs, form: { ...inputs.form, other_holdings: e.target.value } })
                    }}
                  >
                    <option value="no">{t('other_holdings_no')}</option>
                    <option value="yes">{t('other_holdings_yes')}</option>
                  </SettingsSelect>
                </div>
                {inputs.form.other_holdings === 'yes' ? (
                  <div className="space-y-1">
                    <Label htmlFor="k10-other-pct">{t('field_other_holdings_pct')}</Label>
                    <Input {...field(inputs.form, (form) => { setPreview(null); setInputs({ ...inputs, form }) }, 'other_holdings_pct', 'k10-other-pct')} inputMode="decimal" className="tabular-nums" />
                  </div>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">{t('other_holdings_rule')}</p>
              {preview ? (
                <section className="space-y-2">
                  <h3 className={PREVIEW_LABEL_CLASS}>{t('preview_heading')}</h3>
                  <p className="text-[13px] text-muted-foreground">{t('inputs_preview')}</p>
                </section>
              ) : null}
            </div>
          ) : null}
          {footer(() => setInputs(null), () => void submitInputs(true), () => void submitInputs(false), t('save'))}
        </DialogContent>
      </Dialog>

      {/* New loan or security. */}
      <Dialog open={Boolean(loanForm)} onOpenChange={(open) => (open ? null : setLoanForm(null))}>
        <DialogContent size="wide">
          <DialogHeader>
            <DialogTitle>{loanForm?.direction === 'lends' ? t('new_loan_lends') : t('new_loan')}</DialogTitle>
          </DialogHeader>
          {loanForm ? (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="loan-party">{t('field_counterparty')}</Label>
                  <SettingsSelect id="loan-party" value={loanForm.party} onChange={(e) => { setPreview(null); setLoanForm({ ...loanForm, party: e.target.value }) }}>
                    {people.map((p) => (
                      <option key={p.party_id} value={p.party_id}>
                        {p.name}
                      </option>
                    ))}
                    <option value={NEW_PARTY}>{t('new_person')}</option>
                  </SettingsSelect>
                </div>
                {loanForm.party === NEW_PARTY ? (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor="loan-name">{t('field_name')}</Label>
                      <Input {...field(loanForm, (f) => { setPreview(null); setLoanForm(f) }, 'name', 'loan-name')} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="loan-party-kind">{t('field_party_kind')}</Label>
                      <SettingsSelect id="loan-party-kind" value={loanForm.party_kind} onChange={(e) => { setPreview(null); setLoanForm({ ...loanForm, party_kind: e.target.value }) }}>
                        <option value="person">{t('party_kind_person')}</option>
                        <option value="company">{t('party_kind_company')}</option>
                      </SettingsSelect>
                    </div>
                    {loanForm.party_kind === 'company' ? (
                      <div className="space-y-1">
                        <Label htmlFor="loan-org">{t('field_org_number')}</Label>
                        <Input {...field(loanForm, (f) => { setPreview(null); setLoanForm(f) }, 'org_number', 'loan-org')} className="tabular-nums" />
                      </div>
                    ) : null}
                  </>
                ) : null}
                <div className="space-y-1">
                  <Label htmlFor="loan-direction">{t('field_direction')}</Label>
                  <SettingsSelect
                    id="loan-direction"
                    value={loanForm.direction}
                    onChange={(e) => {
                      const direction = e.target.value as LoanDirection
                      setPreview(null)
                      setLoanForm({ ...loanForm, direction, kind: direction === 'borrows' ? 'loan' : loanForm.kind, account: DEFAULT_LOAN_ACCOUNTS[direction].short })
                    }}
                  >
                    <option value="borrows">{t('direction_borrows')}</option>
                    <option value="lends">{t('direction_lends')}</option>
                  </SettingsSelect>
                </div>
                {loanForm.direction === 'lends' ? (
                  <div className="space-y-1">
                    <Label htmlFor="loan-kind">{t('field_kind')}</Label>
                    <SettingsSelect id="loan-kind" value={loanForm.kind} onChange={(e) => { setPreview(null); setLoanForm({ ...loanForm, kind: e.target.value }) }}>
                      <option value="loan">{t('kind_loan')}</option>
                      <option value="security">{t('kind_security')}</option>
                    </SettingsSelect>
                  </div>
                ) : null}
                <div className="space-y-1">
                  <Label htmlFor="loan-principal">{t('field_principal')}</Label>
                  <Input {...field(loanForm, (f) => { setPreview(null); setLoanForm(f) }, 'principal', 'loan-principal')} inputMode="decimal" className="tabular-nums" />
                </div>
                {loanForm.kind === 'loan' ? (
                  <div className="space-y-1">
                    <Label htmlFor="loan-account">{t('field_account')}</Label>
                    <Input {...field(loanForm, (f) => { setPreview(null); setLoanForm(f) }, 'account', 'loan-account')} inputMode="numeric" className="tabular-nums" />
                  </div>
                ) : null}
                <div className="space-y-1">
                  <Label htmlFor="loan-rate">{t('field_interest_rate')}</Label>
                  <Input {...field(loanForm, (f) => { setPreview(null); setLoanForm(f) }, 'interest_rate', 'loan-rate')} inputMode="decimal" className="tabular-nums" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="loan-start">{t('field_start_date')}</Label>
                  <Input {...field(loanForm, (f) => { setPreview(null); setLoanForm(f) }, 'start_date', 'loan-start')} type="date" className="tabular-nums" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="loan-relation">{t('field_relation')}</Label>
                  <SettingsSelect id="loan-relation" value={loanForm.relation} onChange={(e) => { setPreview(null); setLoanForm({ ...loanForm, relation: e.target.value }) }}>
                    {LOAN_RELATIONS.map((r) => (
                      <option key={r} value={r}>
                        {t(`relation_${r}`)}
                      </option>
                    ))}
                  </SettingsSelect>
                </div>
                {loanForm.relation === 'related_person' || loanForm.relation === 'controlled_entity' ? (
                  <div className="space-y-1">
                    <Label htmlFor="loan-related">{t('field_related_to')}</Label>
                    <SettingsSelect id="loan-related" value={loanForm.related_to} onChange={(e) => { setPreview(null); setLoanForm({ ...loanForm, related_to: e.target.value }) }}>
                      <option value="">{t('choose')}</option>
                      {people.map((p) => (
                        <option key={p.party_id} value={p.party_id}>
                          {p.name}
                        </option>
                      ))}
                    </SettingsSelect>
                  </div>
                ) : null}
                {loanForm.direction === 'lends' ? (
                  <div className="space-y-1">
                    <Label htmlFor="loan-exception">{t('field_exception')}</Label>
                    <SettingsSelect id="loan-exception" value={loanForm.exception} onChange={(e) => { setPreview(null); setLoanForm({ ...loanForm, exception: e.target.value }) }}>
                      {LOAN_EXCEPTIONS.map((x) => (
                        <option key={x} value={x}>
                          {t(`exception_${x}`)}
                        </option>
                      ))}
                    </SettingsSelect>
                  </div>
                ) : null}
              </div>
              <div className="space-y-1">
                <Label htmlFor="loan-terms">{t('field_terms')}</Label>
                <Input {...field(loanForm, (f) => { setPreview(null); setLoanForm(f) }, 'terms', 'loan-terms')} />
              </div>
              {previewBlock()}
            </div>
          ) : null}
          {footer(() => setLoanForm(null), () => void submitLoan(true), () => void submitLoan(false), t('save'))}
        </DialogContent>
      </Dialog>

      {/* Change a loan. */}
      <Dialog open={Boolean(loanEdit)} onOpenChange={(open) => (open ? null : setLoanEdit(null))}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{loanEdit ? t('edit_title', { name: loanEdit.loan.party.name }) : ''}</DialogTitle>
          </DialogHeader>
          {loanEdit ? (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="edit-status">{t('field_status')}</Label>
                  <SettingsSelect id="edit-status" value={loanEdit.form.status} onChange={(e) => { setPreview(null); setLoanEdit({ ...loanEdit, form: { ...loanEdit.form, status: e.target.value } }) }}>
                    <option value="active">{t('status_active')}</option>
                    <option value="repaid">{t('status_repaid')}</option>
                    <option value="cancelled">{t('status_cancelled')}</option>
                  </SettingsSelect>
                </div>
                {loanEdit.form.status === 'repaid' ? (
                  <div className="space-y-1">
                    <Label htmlFor="edit-repaid">{t('field_repaid_on')}</Label>
                    <Input {...field(loanEdit.form, (form) => { setPreview(null); setLoanEdit({ ...loanEdit, form }) }, 'repaid_on', 'edit-repaid')} type="date" className="tabular-nums" />
                  </div>
                ) : (
                  <div className="space-y-1">
                    <Label htmlFor="edit-outstanding">{t('field_outstanding')}</Label>
                    <Input {...field(loanEdit.form, (form) => { setPreview(null); setLoanEdit({ ...loanEdit, form }) }, 'outstanding', 'edit-outstanding')} inputMode="decimal" className="tabular-nums" />
                  </div>
                )}
                <div className="space-y-1">
                  <Label htmlFor="edit-rate">{t('field_interest_rate')}</Label>
                  <Input {...field(loanEdit.form, (form) => { setPreview(null); setLoanEdit({ ...loanEdit, form }) }, 'interest_rate', 'edit-rate')} inputMode="decimal" className="tabular-nums" />
                </div>
                {loanEdit.loan.direction === 'lends' ? (
                  <div className="space-y-1">
                    <Label htmlFor="edit-exception">{t('field_exception')}</Label>
                    <SettingsSelect id="edit-exception" value={loanEdit.form.exception} onChange={(e) => { setPreview(null); setLoanEdit({ ...loanEdit, form: { ...loanEdit.form, exception: e.target.value } }) }}>
                      {LOAN_EXCEPTIONS.map((x) => (
                        <option key={x} value={x}>
                          {t(`exception_${x}`)}
                        </option>
                      ))}
                    </SettingsSelect>
                  </div>
                ) : null}
              </div>
              <div className="space-y-1">
                <Label htmlFor="edit-terms">{t('field_terms')}</Label>
                <Input {...field(loanEdit.form, (form) => { setPreview(null); setLoanEdit({ ...loanEdit, form }) }, 'terms', 'edit-terms')} />
              </div>
              {previewBlock()}
            </div>
          ) : null}
          {footer(() => setLoanEdit(null), () => void submitEdit(true), () => void submitEdit(false), t('save'))}
        </DialogContent>
      </Dialog>

      {/* The year's interest. */}
      <Dialog open={Boolean(interest)} onOpenChange={(open) => (open ? null : setInterest(null))}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{interest ? t('interest_title', { name: interest.loan.party.name }) : ''}</DialogTitle>
          </DialogHeader>
          {interest ? (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="int-year">{t('year')}</Label>
                  <Input {...field(interest.form, (form) => { setPreview(null); setInterest({ ...interest, form }) }, 'income_year', 'int-year')} inputMode="numeric" className="tabular-nums" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="int-amount">{t('field_interest_amount')}</Label>
                  <Input {...field(interest.form, (form) => { setPreview(null); setInterest({ ...interest, form }) }, 'interest_amount', 'int-amount')} inputMode="decimal" className="tabular-nums" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="int-tax">{t('field_tax_withheld')}</Label>
                  <Input {...field(interest.form, (form) => { setPreview(null); setInterest({ ...interest, form }) }, 'tax_withheld', 'int-tax')} inputMode="decimal" className="tabular-nums" />
                </div>
              </div>
              {previewBlock()}
            </div>
          ) : null}
          {footer(() => setInterest(null), () => void submitInterest(true), () => void submitInterest(false), t('save'))}
        </DialogContent>
      </Dialog>

      <PersonDetailsDialog
        person={ku20Person}
        hint={t('ku20_person_hint')}
        nameChangeNoted={Boolean(ku20Person && aktiebokParties.has(ku20Person.party_id))}
        onClose={() => setKu20Person(null)}
        onSaved={load}
      />
    </div>
  )
}
