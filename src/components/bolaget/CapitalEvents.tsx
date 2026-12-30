'use client'

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { BolagetHeader } from './BolagetHeader'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { Dialog, DialogConsequence, DialogContent, DialogFailure, DialogFooter, DialogHeader, DialogTitle, useDialogFailure } from '@/components/ui/dialog'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS, QUIET_LINK_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { ContextPicker } from '@/components/common/ContextPicker'
import { NAME_LINK_CLASS, PREVIEW_LABEL_CLASS, ROW_ACTIONS_TD } from './register-table'
import { SettingsSelect } from '@/components/settings/SettingsRows'
import { useToast } from '@/components/ui/use-toast'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { cn, formatCurrency, formatDate, formatRowAmount } from '@/lib/utils'
import { BUTTON_LABEL_CLASS } from '@/components/transactions/list-widths'
import { parseAmountInput, parseDecimalInput } from '@/lib/money'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { CAPITAL_CHANGE_KINDS, DIVIDEND_LIABILITY_ACCOUNT, FONDEMISSION_SOURCE_ACCOUNTS, MINSKNING_PURPOSES } from '@/lib/bolaget/capital/types'
import { usePaymentBankLedger } from '@/lib/reference-data/hooks'
import type { CapitalView } from '@/lib/bolaget/capital/view'
import type { Ku31Status } from '@/lib/bolaget/capital/ku31'
import type { LedgerPayout, LedgerPayoutAwaiting } from '@/lib/bolaget/capital/dividends'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { paidByRoundedTransfers } from '@/lib/bolaget/capital/dividend-math'
import { incomeYearToFile, ku31YearAlreadyDue, ledgerPaymentDay } from '@/lib/bolaget/capital/filing-year'
import { filingGapList, filingGaps, KU31_GAP_KEYS } from './filing-gaps'
import { KuWithdrawals } from './KuWithdrawals'
import { ArrowDownTrayIcon, PlusIcon } from '@/components/icons'

type FormState = Record<string, string>
type Preview = Record<string, unknown>

interface PageData extends CapitalView {
  dividend_years: number[]
  can_download_ku31: boolean
}

interface Person {
  party_id: string
  name: string
  kind: 'person' | 'company'
}

const NEW_PARTY = '__new'
/** The payout choice that books a new verifikat instead of linking one the bank feed booked. */
const NEW_PAYOUT = '__new_payout'

/** An amount as the amount fields take it back (parseAmountInput): decimal comma, no grouping. */
function amountField(amount: number): string {
  return String(amount).replace('.', ',')
}

/** The ledger step's recipient rows for a payout: the aktiebok's split, or one empty row. */
export function suggestedLedgerRows(payouts: readonly LedgerPayoutAwaiting[], payoutId: string): FormState[] {
  const rows = payouts.find((p) => p.journal_entry_id === payoutId)?.suggestion.rows ?? []
  return rows.length > 0 ? rows.map((r) => ({ party: r.party_id, name: '', amount: amountField(r.amount) })) : [{ party: '', name: '', amount: '' }]
}

/** The ledger step's payment day: the one the person gave, else the decision day, else the chosen payout's own day (ledgerPaymentDay). */
export function ledgerFormPaymentDay(form: FormState, payouts: readonly LedgerPayoutAwaiting[]): string {
  return form.paid_on || ledgerPaymentDay(form.decided_on, payouts.find((p) => p.journal_entry_id === form.payout)?.entry_date ?? '')
}

function partyFields(form: FormState, prefix: string): Record<string, unknown> {
  const chosen = form[`${prefix}party`]
  if (chosen && chosen !== NEW_PARTY) return { party_id: chosen }
  return { name: form[`${prefix}name`]?.trim() || null, kind: form[`${prefix}party_kind`] || 'person' }
}

/** The "who received" step: the payouts to choose from, its fields and one row per recipient. */
interface LedgerStep {
  payouts: LedgerPayoutAwaiting[]
  form: FormState
  rows: FormState[]
}

/** The payment day's inkomstår when its KU31 was due already: the step asks whether it was filed (ku31_filed holds the year the person said it of). */
export function ledgerDueYear({ form, payouts }: LedgerStep, today: string): number | null {
  return ku31YearAlreadyDue(ledgerFormPaymentDay(form, payouts), today)
}

/** The "who received" step as POST /api/bolaget/capital/dividends/ledger takes it. */
export function ledgerBody(step: LedgerStep, today: string): Record<string, unknown> {
  // The payment day (when the dividend could be disposed of) decides the KU31 year.
  const paidOn = ledgerFormPaymentDay(step.form, step.payouts) || undefined
  const dueYear = ledgerDueYear(step, today)
  return {
    decided_on: step.form.decided_on || paidOn,
    decided_by: step.form.decided_by,
    paid_on: paidOn,
    payout_entry_id: step.form.payout,
    recipients: step.rows.map((r) => ({ ...partyFields(r, ''), amount: parseAmountInput(r.amount) })),
    ku31_already_filed: dueYear === null ? null : step.form.ku31_filed === String(dueYear),
  }
}

function intOrNull(value: string): number | null {
  const n = Number.parseInt(value.replace(/\s/g, ''), 10)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** The new-dividend form as POST /api/bolaget/capital/dividends takes it. */
export function dividendBody(form: FormState): Record<string, unknown> {
  const amount = form.amount_mode === 'per_share' ? parseDecimalInput(form.amount) : parseAmountInput(form.amount)
  const body: Record<string, unknown> = {
    decided_on: form.decided_on,
    decided_by: form.decided_by,
    payment_date: form.payment_date || null,
    record_date_basis: form.record_date_basis,
    prudence_confirmed: form.prudence_confirmed === 'true',
  }
  if (form.amount_mode === 'per_share') body.amount_per_share = amount
  else body.total_amount = amount
  if (form.record_date_basis === 'other') body.record_date = form.record_date || null
  if (form.note.trim()) body.note = form.note.trim()
  return body
}

/**
 * Kapital och utdelning: the dividends from the stämma decision to the
 * payout with each holder's part, KU31 per inkomstår, the changes of
 * aktiekapital and the aktieägartillskott. Every booking is previewed
 * before it posts (design convention 10).
 */
export function CapitalEvents() {
  const t = useTranslations('bolaget_capital')
  const tCommon = useTranslations('common')
  const tNav = useTranslations('nav')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const paymentLedger = usePaymentBankLedger()

  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<PageData | null>(null)
  // The page (or the KU31 section) could not be read: said in place of what
  // did not load, or as one line under the header when a refresh failed.
  const [loadFailed, setLoadFailed] = useState(false)
  const [ku31Failed, setKu31Failed] = useState(false)
  const [people, setPeople] = useState<Person[]>([])
  const [busy, setBusy] = useState(false)

  const [ku31Year, setKu31Year] = useState<number>(() => incomeYearToFile(todayIsoStockholm()))
  const [ku31Read, setKu31] = useState<Ku31Status | null>(null)
  // Only the chosen year's: until it is read, the figures and the form of the year before it would be saved and downloaded as its own.
  const ku31 = ku31Read?.income_year === ku31Year ? ku31Read : null
  const [ku31Reads, setKu31Reads] = useState(0)
  /** Reads the chosen year's KU31 again, whichever year was chosen when the caller was made. */
  const loadKu31 = useCallback(() => setKu31Reads((reads) => reads + 1), [])
  const [ku31Form, setKu31Form] = useState<FormState>({ famansforetag: '', contact_name: '', contact_phone: '', contact_email: '' })

  const [dividendForm, setDividendForm] = useState<FormState | null>(null)
  const [split, setSplit] = useState<PageData['dividends'][number] | null>(null)
  const [action, setAction] = useState<{ kind: 'book' | 'pay'; dividend: PageData['dividends'][number]; form: FormState; payouts?: LedgerPayout[] } | null>(null)
  const [contributionForm, setContributionForm] = useState<FormState | null>(null)
  const [changeForm, setChangeForm] = useState<FormState | null>(null)
  const [changeBook, setChangeBook] = useState<{ change: PageData['capital_changes'][number]; form: FormState } | null>(null)
  const [ledger, setLedger] = useState<LedgerStep | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  // Cancelling a booked or paid dividend: the stornos it posts, previewed before it is confirmed.
  const [cancelling, setCancelling] = useState<{ dividend: PageData['dividends'][number]; reversals: Array<{ role: 'payout' | 'decision'; voucher: string; entry_date: string }> } | null>(null)
  // A refused save is said where it was pressed: the open dialog's footer
  // (confirmFooter and the cancel dialog), a dividend row's own action under
  // that row, KU31's Spara beside it; never in a toast.
  const [dialogFailure, setDialogFailure] = useDialogFailure(
    Boolean(dividendForm || action || contributionForm || changeForm || changeBook || ledger || cancelling),
  )
  const { failureFor, fail: failRow, clear: clearRow } = useRowFailure()
  const { dialogProps: removeDialogProps, confirm: confirmRemove } = useDestructiveConfirm()
  const [ku31Failure, setKu31Failure] = useState<string | null>(null)

  const fail = useCallback(
    (title: string, body: unknown) => toast({ title, description: getErrorMessage(body, { locale, fallback: title }), variant: 'destructive' }),
    [locale, toast],
  )

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [capital, register] = await Promise.all([fetch('/api/bolaget/capital'), fetch('/api/bolaget/share-register')])
      const body = await capital.json().catch(() => ({}))
      if (!capital.ok) {
        setLoadFailed(true)
        return
      }
      setData(body.data as PageData)
      setLoadFailed(false)
      const reg = await register.json().catch(() => ({}))
      if (register.ok) setPeople(((reg.data?.people ?? []) as Person[]).map((p) => ({ party_id: p.party_id, name: p.name, kind: p.kind })))
    } catch {
      setLoadFailed(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])
  useEffect(() => {
    // A slow answer is dropped once another year, or the same one again, is asked for.
    let current = true
    void (async () => {
      const res = await fetch(`/api/bolaget/capital/ku31/${ku31Year}`).catch(() => null) // unreachable: ku31Failed
      const body = res ? await res.json().catch(() => ({})) : {}
      if (!current) return
      // A year that could not be read must not show another year's figures.
      setKu31Failed(!res?.ok)
      if (!res?.ok) return
      const status = body.data as Ku31Status
      setKu31(status)
      setKu31Form({
        famansforetag: status.famansforetag === null ? '' : String(status.famansforetag),
        contact_name: status.contact.name ?? '',
        contact_phone: status.contact.phone ?? '',
        contact_email: status.contact.email ?? '',
      })
    })()
    return () => {
      current = false
    }
  }, [ku31Year, ku31Reads])

  const years = useMemo(() => {
    // This year and the last too: a dividend of December paid in January is entered on this year's payout and belongs to the last.
    const thisYear = Number(todayIsoStockholm().slice(0, 4))
    const set = new Set([...(data?.dividend_years ?? []), ku31Year, thisYear, thisYear - 1])
    return [...set].sort((a, b) => b - a)
  }, [data, ku31Year])

  /** With rowKey (a row's own action), a refusal is said under that row; otherwise in the open dialog's footer. */
  async function post(url: string, body: unknown, dryRun: boolean, failTitle: string, rowKey?: string): Promise<{ ok: boolean; data?: Preview; warnings?: Array<{ message_sv: string; message_en: string }> }> {
    setBusy(true)
    setDialogFailure(null)
    clearRow()
    try {
      const res = await fetch(`${url}${dryRun ? '?dry_run=true' : ''}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        const text = `${failTitle}: ${getErrorMessage(json, { locale, fallback: failTitle })}`
        if (rowKey) failRow(rowKey, text)
        else setDialogFailure(text)
        return { ok: false }
      }
      return { ok: true, data: json.data as Preview, warnings: json.warnings }
    } finally {
      setBusy(false)
    }
  }

  function done(title: string, warnings?: Array<{ message_sv: string; message_en: string }>) {
    const note = (warnings ?? []).map((w) => (locale === 'en' ? w.message_en : w.message_sv)).join(' ')
    toast({ title, ...(note ? { description: note } : {}) })
    setPreview(null)
    void load()
    loadKu31()
  }

  // ── Dividends ──────────────────────────────────────────────────────

  async function submitDividend(dryRun: boolean) {
    if (!dividendForm) return
    const result = await post('/api/bolaget/capital/dividends', dividendBody(dividendForm), dryRun, t('dividend_failed'))
    if (!result.ok) return
    if (dryRun) return setPreview(result.data ?? null)
    setDividendForm(null)
    done(t('dividend_saved'), result.warnings)
  }

  /**
   * The payout step: a payout verifikat the bank feed already booked for the
   * amount is offered first and chosen by default, so the payout is linked
   * instead of booked twice; booking a new one is the other choice.
   */
  async function openPay(d: PageData['dividends'][number]) {
    setPreview(null)
    const res = await fetch(`/api/bolaget/capital/dividends/${d.dividend_id}/payouts`).catch(() => null) // unreachable: the server refuses a second payout
    const body = res ? await res.json().catch(() => ({})) : {}
    const payouts = res?.ok ? ((body.data?.payouts ?? []) as LedgerPayout[]) : []
    const today = todayIsoStockholm()
    setAction({
      kind: 'pay',
      dividend: d,
      payouts,
      form: { paid_on: d.payment_date <= today ? d.payment_date : today, bank_account: paymentLedger, payout: payouts[0]?.journal_entry_id ?? NEW_PAYOUT },
    })
  }

  const linking = action?.kind === 'pay' && Boolean(action.form.payout) && action.form.payout !== NEW_PAYOUT

  /** What the step says of the payouts it offers: the ones that pay the dividend, or a guess from rounded amounts. */
  function payExistingText(payouts: LedgerPayout[], total: number): string {
    if (!paidByRoundedTransfers(payouts, total)) return t('pay_existing')
    return payouts.length > 1 ? t('pay_existing_rounded_several') : t('pay_existing_rounded')
  }

  async function submitAction(dryRun: boolean) {
    if (!action) return
    const url = `/api/bolaget/capital/dividends/${action.dividend.dividend_id}/${action.kind}`
    const body =
      action.kind === 'book'
        ? { prudence_confirmed: action.form.prudence_confirmed === 'true' || null }
        : linking
          ? { journal_entry_id: action.form.payout }
          : { paid_on: action.form.paid_on || null, bank_account: action.form.bank_account || null, ...((action.payouts ?? []).length > 0 ? { book_new: true } : {}) }
    const result = await post(url, body, dryRun, action.kind === 'book' ? t('book_failed') : t('pay_failed'))
    if (!result.ok) return
    if (dryRun) return setPreview(result.data ?? null)
    setAction(null)
    done(action.kind === 'book' ? t('book_saved') : linking ? t('pay_linked') : t('pay_saved'), result.warnings)
  }

  async function cancelDividend(dividendId: string) {
    const result = await post(`/api/bolaget/capital/dividends/${dividendId}/cancel`, {}, false, t('cancel_failed'), dividendId)
    if (result.ok) done(t('cancel_saved'))
  }

  /** A booked or paid dividend is undone by storno: say which verifikat get one before it posts (convention 10). */
  async function openCancel(d: PageData['dividends'][number]) {
    const result = await post(`/api/bolaget/capital/dividends/${d.dividend_id}/cancel`, {}, true, t('cancel_failed'), d.dividend_id)
    if (!result.ok) return
    const data = result.data ?? {}
    setCancelling({
      dividend: d,
      reversals: (data.reversals as Array<{ role: 'payout' | 'decision'; voucher: string; entry_date: string }> | undefined) ?? [],
    })
  }

  async function confirmCancel() {
    if (!cancelling) return
    const result = await post(`/api/bolaget/capital/dividends/${cancelling.dividend.dividend_id}/cancel`, {}, false, t('cancel_failed'))
    if (!result.ok) return
    setCancelling(null)
    done(t('cancel_saved'), result.warnings)
  }

  // ── KU31 ───────────────────────────────────────────────────────────

  async function saveKu31() {
    setBusy(true)
    setKu31Failure(null)
    try {
      const res = await fetch(`/api/bolaget/capital/ku31/${ku31Year}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          famansforetag: ku31Form.famansforetag === '' ? null : ku31Form.famansforetag === 'true',
          contact_name: ku31Form.contact_name,
          contact_phone: ku31Form.contact_phone,
          contact_email: ku31Form.contact_email,
        }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) return setKu31Failure(`${t('ku31_save_failed')}: ${getErrorMessage(body, { locale, fallback: t('ku31_save_failed') })}`)
      toast({ title: t('ku31_saved') })
      // Read again and not taken from the answer: another year can be chosen by now, or a read from before the save under way.
      loadKu31()
    } finally {
      setBusy(false)
    }
  }

  // ── Contributions and capital changes ──────────────────────────────

  async function submitContribution(dryRun: boolean) {
    if (!contributionForm) return
    // In the books already: it enters the register and nothing is booked, so there is no account to name.
    const alreadyBooked = contributionForm.already_booked === 'true'
    if (!contributionForm.promised_on) return setDialogFailure(t('contribution_date_missing'))
    const holder = partyFields(contributionForm, '')
    const body = {
      kind: contributionForm.kind,
      ...(contributionForm.kind === 'repayment'
        ? { repays_contribution_id: contributionForm.repays_contribution_id || null, decided_on: contributionForm.decided_on || null, decided_by: contributionForm.decided_by || null }
        : { party_id: holder.party_id ?? null, holder_name: holder.name ?? null, holder_kind: holder.kind ?? null, conditional: contributionForm.conditional === 'true' }),
      promised_on: contributionForm.promised_on,
      amount: parseAmountInput(contributionForm.amount),
      ...(alreadyBooked ? { already_booked: true } : { counter_account: contributionForm.counter_account || null }),
      // Booked from a preview that named the same one booked already: this is another.
      ...(dryRun ? {} : { besides_contribution_ids: preview?.same_booked_contribution_ids ?? null }),
    }
    const result = await post('/api/bolaget/capital/contributions', body, dryRun, t(alreadyBooked ? 'contribution_register_failed' : 'contribution_failed'))
    // A refusal may say it is booked already: a new preview shows which one.
    if (!result.ok) return setPreview(null)
    if (dryRun) return setPreview(result.data ?? null)
    setContributionForm(null)
    done(t(alreadyBooked ? 'contribution_registered' : 'contribution_saved'), result.warnings)
  }

  /** One entered as already booked has no verifikat to correct: entered wrong, it is taken out of the register. */
  async function removeContribution(c: PageData['contributions'][number]) {
    await confirmRemove(
      {
        title: t('contribution_remove_title'),
        description: t('contribution_remove_description', { name: c.name, date: formatDate(c.promised_on), amount: formatCurrency(c.amount) }),
        confirmLabel: t('contribution_remove'),
        variant: 'destructive',
      },
      async () => {
        const failed = t('contribution_remove_failed')
        const res = await fetch(`/api/bolaget/capital/contributions/${c.shareholder_contribution_id}/cancel`, { method: 'POST' }).catch(() => null) // unreachable: said as failed
        if (!res?.ok) return `${failed}: ${getErrorMessage(res ? await res.json().catch(() => ({})) : null, { locale, fallback: failed })}`
        done(t('contribution_removed'))
      },
    )
  }

  async function submitChange(dryRun: boolean) {
    if (!changeForm) return
    const kind = changeForm.kind
    const body: Record<string, unknown> = {
      kind,
      decided_on: changeForm.decided_on,
      decided_by: changeForm.decided_by,
      share_count: intOrNull(changeForm.share_count) ?? 0,
    }
    const capital = parseAmountInput(changeForm.share_capital_amount)
    if (capital !== null) body.share_capital_amount = capital
    if (kind === 'nyemission') {
      body.price_per_share = parseDecimalInput(changeForm.price_per_share)
      const bound = parseAmountInput(changeForm.premium_bound_amount ?? '')
      if (bound !== null && bound > 0) body.premium_bound_amount = bound
      const count = intOrNull(changeForm.allot_count)
      if (count) body.allotments = [{ ...partyFields(changeForm, 'allot_'), share_count: count }]
      if (changeForm.decided_by === 'styrelse' && changeForm.stamma_approved_on) body.stamma_approved_on = changeForm.stamma_approved_on
    }
    if (kind === 'fondemission') body.source_account = changeForm.source_account
    if (kind === 'minskning') body.purpose = changeForm.purpose
    const result = await post('/api/bolaget/capital/changes', body, dryRun, t('change_failed'))
    if (!result.ok) return
    if (dryRun) return setPreview(result.data ?? null)
    setChangeForm(null)
    done(t('change_saved'), result.warnings)
  }

  async function submitChangeBook(dryRun: boolean) {
    if (!changeBook) return
    const body = { step: changeBook.form.step, date: changeBook.form.date, bank_account: changeBook.form.bank_account || null }
    const result = await post(`/api/bolaget/capital/changes/${changeBook.change.capital_change_id}/book`, body, dryRun, t('change_book_failed'))
    if (!result.ok) return
    if (dryRun) return setPreview(result.data ?? null)
    setChangeBook(null)
    done(t('change_book_saved'), result.warnings)
  }

  // ── Who received (dividends booked before the aktiebok) ────────────

  /** Opens "who received" on a payout (the only one when none is named), its rows the aktiebok's split. */
  async function openLedger(year: number, payoutId?: string) {
    const res = await fetch(`/api/bolaget/capital/dividends/ledger?year=${year}`)
    const body = await res.json().catch(() => ({}))
    if (!res.ok) return fail(t('load_failed'), body)
    setPreview(null)
    const payouts = body.data.payouts as LedgerPayoutAwaiting[]
    const chosen = payoutId ?? (payouts.length === 1 ? payouts[0]!.journal_entry_id : '')
    setLedger({ payouts, form: { year: String(year), payout: chosen, decided_on: '', paid_on: '', decided_by: 'arsstamma', ku31_filed: '' }, rows: suggestedLedgerRows(payouts, chosen) })
  }

  const dueYear = ledger ? ledgerDueYear(ledger, todayIsoStockholm()) : null

  async function submitLedger(dryRun: boolean) {
    if (!ledger) return
    const result = await post('/api/bolaget/capital/dividends/ledger', ledgerBody(ledger, todayIsoStockholm()), dryRun, t('ledger_failed'))
    if (!result.ok) return
    if (dryRun) return setPreview(result.data ?? null)
    setLedger(null)
    done(t('ledger_saved'))
  }

  // ── Rendering helpers ──────────────────────────────────────────────

  const field = <S extends FormState>(state: S, set: (s: S) => void, key: string) => ({
    id: `cap-${key}`,
    value: state[key] ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => set({ ...state, [key]: e.target.value }),
  })

  function partyPicker<S extends FormState>(state: S, set: (s: S) => void, prefix: string, label: string) {
    const chosen = state[`${prefix}party`] ?? ''
    return (
      <>
        <div className="space-y-1">
          <Label htmlFor={`cap-${prefix}party`}>{label}</Label>
          <SettingsSelect id={`cap-${prefix}party`} value={chosen || NEW_PARTY} onChange={(e) => set({ ...state, [`${prefix}party`]: e.target.value })}>
            <option value={NEW_PARTY}>{t('party_new')}</option>
            {people.map((p) => (
              <option key={p.party_id} value={p.party_id}>
                {p.name}
              </option>
            ))}
          </SettingsSelect>
        </div>
        {(!chosen || chosen === NEW_PARTY) && (
          <div className="space-y-1">
            <Label htmlFor={`cap-${prefix}name`}>{t('party_name')}</Label>
            <Input {...field(state, set, `${prefix}name`)} maxLength={200} data-ph-mask="" />
          </div>
        )}
      </>
    )
  }

  function previewBlock() {
    if (!preview) return null
    const lines = (preview.lines as Array<{ account_number: string; debit: number; credit: number }> | undefined) ?? []
    const holders = (preview.holders as Array<{ party_id: string; name: string; identity: string | null; share_count: number; amount: number }> | undefined) ?? []
    const warnings = (preview.warnings as string[] | undefined) ?? []
    // A dividend's preview carries the ABL 17:3 check: what is left of the fritt eget kapital, and on which balance sheet.
    const equity = (preview.equity as { available: number | null; balance_date: string | null } | undefined) ?? null
    return (
      <section className="space-y-3">
        <h3 className={PREVIEW_LABEL_CLASS}>{t('preview_heading')}</h3>
        {preview.already_booked === true && (
          <p className="text-[13px]">
            {t(
              preview.kind === 'repayment'
                ? 'contribution_preview_already_repaid'
                : preview.conditional === true
                  ? 'contribution_preview_already_booked'
                  : 'contribution_preview_already_booked_unconditional',
            )}
          </p>
        )}
        {typeof preview.total_amount === 'number' && (
          <div className="space-y-1 text-[13px]">
            <p>
              {t('preview_total')}: <span className="tabular-nums">{formatCurrency(preview.total_amount)}</span>
            </p>
            {equity && equity.available !== null && equity.balance_date ? (
              <p className="text-muted-foreground">
                {t('preview_free_equity', { amount: formatCurrency(equity.available), date: formatDate(equity.balance_date) })}
              </p>
            ) : null}
          </div>
        )}
        {holders.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  <th className={VTH_CLASS}>{t('col_holder')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>{t('col_shares')}</th>
                  <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('col_amount')}</th>
                </tr>
              </thead>
              <tbody>
                {holders.map((h) => (
                  <tr key={h.party_id}>
                    <td className={VTD_CLASS} data-ph-mask="">
                      {h.name}
                      {h.identity ? <span className="ml-2 text-muted-foreground tabular-nums">{h.identity}</span> : null}
                    </td>
                    <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{h.share_count.toLocaleString('sv-SE')}</td>
                    <td className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums')}>{formatRowAmount(h.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {lines.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  <th className={VTH_CLASS}>{t('col_account')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>{t('col_debit')}</th>
                  <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('col_credit')}</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={`${l.account_number}-${i}`}>
                    <td className={cn(VTD_CLASS, 'font-mono tabular-nums')}>{l.account_number}</td>
                    <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{l.debit ? formatRowAmount(l.debit) : ''}</td>
                    <td className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums')}>{l.credit ? formatRowAmount(l.credit) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {warnings.map((w) => (
          <AttnLine key={w}>{w}</AttnLine>
        ))}
      </section>
    )
  }

  /** Under the payout: which day's aktiebok the suggested rows come from. */
  function ledgerSplitNote(state: NonNullable<typeof ledger>) {
    const suggestion = state.payouts.find((p) => p.journal_entry_id === state.form.payout)?.suggestion
    if (!suggestion || suggestion.rows.length === 0) return null
    return <p className="text-xs text-muted-foreground sm:col-span-2">{t('ledger_split_note', { date: formatDate(suggestion.as_of) })}</p>
  }

  function confirmFooter(onCancel: () => void, submit: (dryRun: boolean) => void, confirmLabel: string) {
    return (
      <DialogFooter>
        {dialogFailure && <DialogFailure>{dialogFailure}</DialogFailure>}
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          {t('cancel')}
        </Button>
        {preview ? (
          <Button onClick={() => submit(false)} loading={busy}>
            {confirmLabel}
          </Button>
        ) : (
          <Button onClick={() => submit(true)} loading={busy}>
            {t('preview_action')}
          </Button>
        )}
      </DialogFooter>
    )
  }

  const statusLabel = (status: string) => t(`status_${status}`)

  /** No payout without a recipient, no dividend to report, nothing filed to take back and nothing to warn about: the server's KU31_NO_RECIPIENTS case. */
  function ku31NothingToFile(status: Ku31Status): boolean {
    return (
      status.ledger_payouts.length === 0 &&
      !status.recipients.some((r) => r.reported) &&
      !(status.withdrawals ?? []).some((w) => !w.never_filed) &&
      (status.warnings ?? []).length === 0
    )
  }

  /** What keeps the KU31 file from being made, or what it leaves out, as one sentence (convention 6); the rows keep their own chips. */
  function ku31Attention(status: Ku31Status): string {
    const blocking = filingGaps(status.blockers, KU31_GAP_KEYS, status.income_year, { KU31_UNBOOKED_DIVIDEND: status.unbooked_dividends, KU31_LEDGER_PAYOUT: status.ledger_payouts.length })
    const gaps = [...blocking, ...filingGaps(status.warnings ?? [], KU31_GAP_KEYS, status.income_year, { KU31_EQUITY_PAYOUT: (status.equity_payouts ?? []).length })]
    return t(blocking.length > 0 ? 'ku31_blocked' : 'ku31_check', { list: filingGapList(gaps, (key, values) => t(key, values), locale) })
  }

  /** The payouts without recipients the KU31 section lists: through 2898 (they block) and straight from eget kapital (warned about). */
  function ku31Unrecorded(status: Ku31Status): LedgerPayout[] {
    return [...status.ledger_payouts, ...(status.equity_payouts ?? [])]
  }

  /** A payout's account, said only when it is not 2898: "straight from 2091". */
  function payoutSource(p: LedgerPayout): string | null {
    return p.account && p.account !== DIVIDEND_LIABILITY_ACCOUNT ? t('ledger_from_account', { account: p.account }) : null
  }

  if (loading && !data) {
    return (
      <div className="space-y-8">
        <BolagetHeader title={tNav('v3_capital')} help={t('help')} />
        <LateReveal>
          <Skeleton className="h-40 w-full" />
        </LateReveal>
      </div>
    )
  }

  if (loadFailed && !data) {
    return (
      <div className="space-y-8">
        <BolagetHeader title={tNav('v3_capital')} help={t('help')} />
        <LoadError title={t('load_failed')} onRetry={() => void load()} />
      </div>
    )
  }

  const dividends = data?.dividends ?? []
  const contributions = data?.contributions ?? []
  const changes = data?.capital_changes ?? []
  /** Only one entered as already booked can be taken out of the register again. */
  const removable = canWrite && contributions.some((c) => c.origin === 'ledger')
  const villkorade = contributions.filter((c) => c.kind === 'contribution' && c.conditional && c.status === 'booked')

  return (
    <div className="space-y-8">
      <BolagetHeader
        title={tNav('v3_capital')}
        help={t('help')}
        action={
          canWrite ? (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" data-topbar-overflow-host="">
                    {t('more_actions')}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onSelect={() => {
                      setPreview(null)
                      setContributionForm({ kind: 'contribution', party: '', name: '', party_kind: 'person', promised_on: todayIsoStockholm(), amount: '', conditional: '', already_booked: '', counter_account: paymentLedger, repays_contribution_id: '', decided_on: '', decided_by: 'arsstamma' })
                    }}
                  >
                    {t('new_contribution')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      setPreview(null)
                      setChangeForm({ kind: 'nyemission', decided_on: todayIsoStockholm(), decided_by: 'extra_stamma', share_count: '', share_capital_amount: '', price_per_share: '', premium_bound_amount: '', stamma_approved_on: '', source_account: FONDEMISSION_SOURCE_ACCOUNTS[0], purpose: 'forlusttackning', allot_party: '', allot_name: '', allot_count: '' })
                    }}
                  >
                    {t('new_change')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void openLedger(ku31Year)}>{t('ledger_action')}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                onClick={() => {
                  setPreview(null)
                  setDividendForm({ decided_on: todayIsoStockholm(), decided_by: 'arsstamma', amount_mode: 'per_share', amount: '', payment_date: '', record_date_basis: 'decision_date', record_date: '', prudence_confirmed: '', note: '' })
                }}
              >
                <PlusIcon className="h-4 w-4" />
                {t('new_dividend')}
              </Button>
            </>
          ) : undefined
        }
      />

      {loadFailed && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void load() }}>{tCommon('refresh_failed')}</AttnLine>
      )}

      <section className="space-y-3">
        <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('dividends_heading')}</h2>
        {dividends.length === 0 ? (
          <EmptyState
            title={t('dividends_empty_title')}
            description={ku31 && ku31.ledger_payouts.length > 0 ? t('dividends_empty_ledger_body', { count: ku31.ledger_payouts.length, year: ku31.income_year }) : t('dividends_empty_body')}
          />
        ) : (
          <div className={cn(LIST_BLEED_CLASS, '@container overflow-x-auto')}>
<table className="stagger-enter w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={TH_CLASS}>{t('col_decided_on')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_per_share')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_total')}</th>
                <th className={TH_CLASS}>{t('col_payment_date')}</th>
                <th className={TH_CLASS}>{t('col_status')}</th>
                <th className={TH_CLASS} />
              </tr>
            </thead>
            <tbody>
              {dividends.map((d) => (
                <Fragment key={d.dividend_id}>
                <tr className="group hover:bg-secondary/35">
                  <td className={cn(TD_CLASS, 'date-figures')}>
                    <button type="button" className={NAME_LINK_CLASS} onClick={() => setSplit(d)}>
                      {formatDate(d.decided_on)}
                    </button>
                  </td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{d.amount_per_share !== null ? formatRowAmount(d.amount_per_share) : ''}</td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatRowAmount(d.total_amount)}</td>
                  <td className={cn(TD_CLASS, 'date-figures')}>{formatDate(d.payment_date)}</td>
                  <td className={TD_CLASS}>
                    {d.unposted_step !== null ? (
                      <Badge variant="outline">{t(`status_unposted_${d.unposted_step}`)}</Badge>
                    ) : d.status === 'paid' || d.status === 'cancelled' ? (
                      <span className="text-xs text-muted-foreground">{statusLabel(d.status)}</span>
                    ) : (
                      <Badge variant="outline">{statusLabel(d.status)}</Badge>
                    )}
                  </td>
                  <td className={ROW_ACTIONS_TD}>
                    {canWrite && (d.status === 'decided' || d.unposted_step === 'decision') && (
                      <span className="flex justify-end">
                        {/* One recorded from the ledger and saved by half is booked already: it is cancelled and recorded again. */}
                        {d.origin === 'ledger' ? null : (
                          <Button variant="row" onClick={() => { setPreview(null); setAction({ kind: 'book', dividend: d, form: { prudence_confirmed: d.prudence_confirmed ? 'true' : '' } }) }}>
                            {/* It opens the booking to look through, so never a bare Bokför. */}
                            <span className={BUTTON_LABEL_CLASS.normal.short}>{t('review_action')}</span>
                            <span className={BUTTON_LABEL_CLASS.normal.whole}>{t('review_and_book_action')}</span>
                          </Button>
                        )}
                        {/* One whose booking is unfinished may have been booked since the page was read: previewed like a booked one. */}
                        <Button variant="row" onClick={() => void (d.status === 'decided' ? cancelDividend(d.dividend_id) : openCancel(d))}>
                          {t('cancel_action')}
                        </Button>
                      </span>
                    )}
                    {canWrite && (d.status === 'booked' || d.status === 'paid') && d.unposted_step !== 'decision' && (
                      <span className="flex justify-end">
                        {(d.status === 'booked' || d.unposted_step === 'payout') && (
                          <Button variant="row" onClick={() => void openPay(d)}>
                            {t('pay_action')}
                          </Button>
                        )}
                        <Button variant="row" onClick={() => void openCancel(d)}>
                          {t('cancel_action')}
                        </Button>
                      </span>
                    )}
                  </td>
                </tr>
                {failureFor(d.dividend_id) && (
                  <tr>
                    <td colSpan={6} className="px-2 pb-2">
                      <RowFailure>{failureFor(d.dividend_id)}</RowFailure>
                    </td>
                  </tr>
                )}
                </Fragment>
              ))}
            </tbody>
          </table>
</div>
        )}
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('ku31_heading')}</h2>
          <ContextPicker
            ariaLabel={t('ku31_year')}
            triggerLabel={`${t('ku31_year')} ${ku31Year}`}
            items={years.map((y) => ({ id: String(y), label: String(y) }))}
            value={String(ku31Year)}
            onChange={(id) => setKu31Year(Number(id))}
          />
        </div>
        {ku31Failed ? (
          <LoadError onRetry={loadKu31} />
        ) : ku31 && (
          <div className="space-y-4">
            {/* Nothing to report and nothing filed to take back (the KU31_NO_RECIPIENTS rule): no deadline, gaps or file, one line.
                The fåmansföretag answer and the contact person stay: KU20 reads them from here too. */}
            {ku31NothingToFile(ku31) ? (
              <p className="text-[13px] text-muted-foreground">{t('ku31_nothing', { year: ku31.income_year })}</p>
            ) : (
              <p className="text-[13px] text-muted-foreground">{t('ku31_deadline', { date: formatDate(ku31.deadline) })}</p>
            )}
            {ku31Unrecorded(ku31).length > 0 && (
              <div className="space-y-2">
                <h3 className={PREVIEW_LABEL_CLASS}>{t('ku31_ledger_heading')}</h3>
                <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
                  <table className="w-full border-collapse text-[13px]">
                    <thead>
                      <tr>
                        <th className={TH_CLASS}>{t('col_voucher')}</th>
                        <th className={TH_CLASS}>{t('col_date')}</th>
                        <th className={cn(TH_CLASS, 'text-right')}>{t('col_amount')}</th>
                        <th className={TH_CLASS} />
                      </tr>
                    </thead>
                    <tbody>
                      {ku31Unrecorded(ku31).map((p) => (
                        <tr key={p.journal_entry_id} className="group hover:bg-secondary/35">
                          <td className={TD_CLASS}>
                            <span className="font-mono tabular-nums">{p.voucher}</span>
                            {payoutSource(p) ? <span className="ml-2 text-xs text-muted-foreground">{payoutSource(p)}</span> : null}
                          </td>
                          <td className={cn(TD_CLASS, 'date-figures')}>{formatDate(p.entry_date)}</td>
                          <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatRowAmount(p.amount)}</td>
                          <td className={ROW_ACTIONS_TD}>
                            {canWrite && (
                              <Button variant="row" onClick={() => void openLedger(ku31Year, p.journal_entry_id)}>
                                {t('ku31_ledger_action')}
                              </Button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
            {ku31.recipients.length > 0 && (
              <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
<table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr>
                    <th className={TH_CLASS}>{t('col_holder')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('col_amount')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('col_reported')}</th>
                    <th className={TH_CLASS} />
                  </tr>
                </thead>
                <tbody>
                  {ku31.recipients.map((r) => (
                    <tr key={r.party_id} className="hover:bg-secondary/35">
                      <td className={TD_CLASS} data-ph-mask="">
                        {r.name}
                        {r.identity ? <span className="ml-2 text-muted-foreground tabular-nums">{r.identity}</span> : null}
                      </td>
                      <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatRowAmount(r.amount)}</td>
                      <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{r.reported ? formatRowAmount(r.reported_amount) : ''}</td>
                      <td className={TD_CLASS}>
                        {r.reason === 'legal_person' ? (
                          <span className="text-xs text-muted-foreground">{t('ku31_legal_person')}</span>
                        ) : r.reason === 'foreign_resident' ? (
                          <span className="text-xs text-muted-foreground">{t('ku31_foreign_resident')}</span>
                        ) : r.reason === 'personnummer_missing' ? (
                          <Badge variant="warning">{t('ku31_personnummer_missing')}</Badge>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
</div>
            )}
            <KuWithdrawals withdrawals={ku31.withdrawals ?? []} canAdmin={Boolean(data?.can_download_ku31)} onChanged={loadKu31} />
            {(ku31.blockers.length > 0 || (ku31.warnings ?? []).length > 0) && !ku31NothingToFile(ku31) && (
              <AttnLine
                action={
                  canWrite && ku31Unrecorded(ku31).length > 0
                    ? { label: t('ku31_ledger_action'), onClick: () => void openLedger(ku31Year) }
                    : ku31.blockers.some((b) => b.code === 'KU31_PERSONNUMMER_MISSING')
                      ? { label: tNav('v3_share_register'), href: '/bolaget/aktiebok' }
                      : undefined
                }
              >
                {ku31Attention(ku31)}
              </AttnLine>
            )}
            <div className="grid max-w-[760px] gap-4 sm:grid-cols-2">
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="cap-famans">{t('ku31_famans_question')}</Label>
                <p className="text-xs text-muted-foreground">
                  {ku31.famansforetag_derivation.holders === 0
                    ? t('ku31_famans_suggest_empty')
                    : ku31.famansforetag_derivation.derived
                      ? t('ku31_famans_suggest_yes', { pct: ku31.famansforetag_derivation.top_four_votes_pct })
                      : t('ku31_famans_suggest_no', { pct: ku31.famansforetag_derivation.top_four_votes_pct })}
                </p>
                <SettingsSelect id="cap-famans" value={ku31Form.famansforetag || 'unanswered'} onChange={(e) => setKu31Form({ ...ku31Form, famansforetag: e.target.value === 'unanswered' ? '' : e.target.value })} wrapperClassName="max-w-sm" disabled={!canWrite}>
                  <option value="unanswered">{t('ku31_famans_unanswered')}</option>
                  <option value="true">{t('ku31_famans_yes')}</option>
                  <option value="false">{t('ku31_famans_no')}</option>
                </SettingsSelect>
              </div>
              <div className="space-y-1">
                <Label htmlFor="cap-contact_name">{t('ku31_contact_name')}</Label>
                <Input {...field(ku31Form, setKu31Form, 'contact_name')} maxLength={50} disabled={!canWrite} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="cap-contact_phone">{t('ku31_contact_phone')}</Label>
                <Input {...field(ku31Form, setKu31Form, 'contact_phone')} maxLength={20} disabled={!canWrite} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="cap-contact_email">{t('ku31_contact_email')}</Label>
                <Input {...field(ku31Form, setKu31Form, 'contact_email')} type="email" maxLength={254} disabled={!canWrite} />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canWrite && (
                <Button variant="outline" onClick={saveKu31} loading={busy}>
                  {t('ku31_save')}
                </Button>
              )}
              <RowFailure className="basis-full">{ku31Failure}</RowFailure>
              {data?.can_download_ku31 && ku31.ready ? (
                <Button variant="outline" asChild>
                  <a href={`/api/bolaget/capital/ku31/${ku31Year}/file`}>
                    <ArrowDownTrayIcon className="h-4 w-4" />
                    {t('ku31_download')}
                  </a>
                </Button>
              ) : ku31NothingToFile(ku31) ? null : (
                <Button variant="outline" disabled>
                  <ArrowDownTrayIcon className="h-4 w-4" />
                  {t('ku31_download')}
                </Button>
              )}
              {/* SFL 34 kap. 3 §: each recipient is told by 31 January what the kontrolluppgift states. */}
              {canWrite && ku31.ready && (
                <Button variant="outline" asChild>
                  <a href={`/api/bolaget/capital/ku31/${ku31Year}/statements`}>
                    <ArrowDownTrayIcon className="h-4 w-4" />
                    {t('ku31_statements_download')}
                  </a>
                </Button>
              )}
              {!data?.can_download_ku31 && !ku31NothingToFile(ku31) && <span className="text-xs text-muted-foreground">{t('ku31_admin_only')}</span>}
            </div>
            {!ku31NothingToFile(ku31) && <p className="max-w-[760px] text-xs text-muted-foreground">{t('ku31_how_to_file')}</p>}
          </div>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('changes_heading')}</h2>
        {changes.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">{t('changes_empty')}</p>
        ) : (
          <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
<table className="stagger-enter w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={TH_CLASS}>{t('col_kind')}</th>
                <th className={TH_CLASS}>{t('col_decided_on')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_shares')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_share_capital')}</th>
                <th className={TH_CLASS}>{t('col_registered_on')}</th>
                <th className={TH_CLASS} />
              </tr>
            </thead>
            <tbody>
              {changes.map((c) => (
                <tr key={c.capital_change_id} className="group hover:bg-secondary/35">
                  <td className={TD_CLASS}>{t(`change_kind_${c.kind}`)}</td>
                  <td className={cn(TD_CLASS, 'date-figures')}>{formatDate(c.decided_on)}</td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{c.share_count.toLocaleString('sv-SE')}</td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatRowAmount(c.share_capital_amount)}</td>
                  <td className={cn(TD_CLASS, 'date-figures')}>{c.registered_on ? formatDate(c.registered_on) : <Badge variant="outline">{t('not_registered')}</Badge>}</td>
                  <td className={ROW_ACTIONS_TD}>
                    {canWrite && c.status === 'decided' && (
                      <span className="flex justify-end">
                        {c.kind === 'nyemission' && !c.payment_entry_id && (
                          <Button variant="row" onClick={() => { setPreview(null); setChangeBook({ change: c, form: { step: 'payment', date: todayIsoStockholm(), bank_account: paymentLedger } }) }}>
                            {t('change_pay_action')}
                          </Button>
                        )}
                        {(c.kind !== 'nyemission' || c.payment_entry_id) && (
                          <Button variant="row" onClick={() => { setPreview(null); setChangeBook({ change: c, form: { step: 'registration', date: todayIsoStockholm(), bank_account: '' } }) }}>
                            {t('change_register_action')}
                          </Button>
                        )}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
</div>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('contributions_heading')}</h2>
        {contributions.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">{t('contributions_empty')}</p>
        ) : (
          <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
<table className="stagger-enter w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={TH_CLASS}>{t('col_holder')}</th>
                <th className={TH_CLASS}>{t('col_date')}</th>
                <th className={TH_CLASS}>{t('col_kind')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_amount')}</th>
                {removable && <th className={TH_CLASS} />}
              </tr>
            </thead>
            <tbody>
              {contributions.map((c) => (
                <tr key={c.shareholder_contribution_id} className="hover:bg-secondary/35">
                  <td className={TD_CLASS} data-ph-mask="">{c.name}</td>
                  <td className={cn(TD_CLASS, 'date-figures')}>{formatDate(c.promised_on)}</td>
                  <td className={cn(TD_CLASS, 'text-muted-foreground')}>
                    {c.kind === 'repayment' ? t('contribution_repayment') : c.conditional ? t('contribution_conditional') : t('contribution_unconditional')}
                  </td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatRowAmount(c.kind === 'repayment' ? -c.amount : c.amount)}</td>
                  {removable && (
                    <td className={ROW_ACTIONS_TD}>
                      {c.origin === 'ledger' && (
                        <Button variant="row" onClick={() => void removeContribution(c)}>
                          {t('contribution_remove')}
                        </Button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
</div>
        )}
      </section>

      {/* The split of one dividend per holder. */}
      <Dialog open={Boolean(split)} onOpenChange={(open) => (open ? null : setSplit(null))}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{split ? t('split_title', { date: formatDate(split.decided_on) }) : ''}</DialogTitle>
          </DialogHeader>
          {split && (
            <div className="space-y-3">
              <p className="text-[13px] text-muted-foreground">{t('split_basis', { date: formatDate(split.record_date) })}</p>
              <table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr>
                    <th className={TH_CLASS}>{t('col_holder')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('col_shares')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('col_amount')}</th>
                  </tr>
                </thead>
                <tbody>
                  {split.holders.map((h) => (
                    <tr key={h.party_id}>
                      <td className={TD_CLASS} data-ph-mask="">
                        {h.name}
                        {h.identity ? <span className="ml-2 text-muted-foreground tabular-nums">{h.identity}</span> : null}
                      </td>
                      <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{h.share_count.toLocaleString('sv-SE')}</td>
                      <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatRowAmount(h.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* New dividend. */}
      <Dialog open={Boolean(dividendForm)} onOpenChange={(open) => (open ? null : setDividendForm(null))}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('new_dividend')}</DialogTitle>
          </DialogHeader>
          {dividendForm && (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="cap-decided_on">{t('field_decided_on')}</Label>
                  <Input {...field(dividendForm, setDividendForm, 'decided_on')} type="date" className="tabular-nums" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cap-decided_by">{t('field_decided_by')}</Label>
                  <SettingsSelect id="cap-decided_by" value={dividendForm.decided_by} onChange={(e) => setDividendForm({ ...dividendForm, decided_by: e.target.value })}>
                    <option value="arsstamma">{t('decided_by_arsstamma')}</option>
                    <option value="extra_stamma">{t('decided_by_extra_stamma')}</option>
                  </SettingsSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cap-amount_mode">{t('field_amount_mode')}</Label>
                  <SettingsSelect id="cap-amount_mode" value={dividendForm.amount_mode} onChange={(e) => setDividendForm({ ...dividendForm, amount_mode: e.target.value })}>
                    <option value="per_share">{t('amount_mode_per_share')}</option>
                    <option value="total">{t('amount_mode_total')}</option>
                  </SettingsSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cap-amount">{t('field_amount')}</Label>
                  <Input {...field(dividendForm, setDividendForm, 'amount')} inputMode="decimal" className="tabular-nums" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cap-payment_date">{t('field_payment_date')}</Label>
                  <Input {...field(dividendForm, setDividendForm, 'payment_date')} type="date" className="tabular-nums" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cap-record_date_basis">{t('field_record_date_basis')}</Label>
                  <SettingsSelect id="cap-record_date_basis" value={dividendForm.record_date_basis} onChange={(e) => setDividendForm({ ...dividendForm, record_date_basis: e.target.value })}>
                    <option value="decision_date">{t('record_basis_decision_date')}</option>
                    <option value="payment_date">{t('record_basis_payment_date')}</option>
                    <option value="other">{t('record_basis_other')}</option>
                  </SettingsSelect>
                </div>
                {dividendForm.record_date_basis === 'other' && (
                  <div className="space-y-1">
                    <Label htmlFor="cap-record_date">{t('field_record_date')}</Label>
                    <Input {...field(dividendForm, setDividendForm, 'record_date')} type="date" className="tabular-nums" />
                  </div>
                )}
              </div>
              <div className="flex items-start gap-2">
                <Checkbox id="cap-prudence" checked={dividendForm.prudence_confirmed === 'true'} onCheckedChange={(v) => setDividendForm({ ...dividendForm, prudence_confirmed: v === true ? 'true' : '' })} />
                <Label htmlFor="cap-prudence" className="text-[13px] font-normal leading-5">
                  {t('field_prudence')}
                </Label>
              </div>
              {previewBlock()}
            </div>
          )}
          {confirmFooter(() => setDividendForm(null), (d) => void submitDividend(d), t('dividend_confirm'))}
        </DialogContent>
      </Dialog>

      {/* Book or pay a dividend. */}
      <Dialog open={Boolean(action)} onOpenChange={(open) => (open ? null : setAction(null))}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{action?.kind === 'pay' ? t('pay_title') : t('book_title')}</DialogTitle>
          </DialogHeader>
          {action && (
            <div className="space-y-4">
              {action.kind === 'book' ? (
                <div className="flex items-start gap-2">
                  <Checkbox id="cap-book-prudence" checked={action.form.prudence_confirmed === 'true'} onCheckedChange={(v) => setAction({ ...action, form: { ...action.form, prudence_confirmed: v === true ? 'true' : '' } })} />
                  <Label htmlFor="cap-book-prudence" className="text-[13px] font-normal leading-5">
                    {t('field_prudence')}
                  </Label>
                </div>
              ) : (
                <div className="grid gap-4 sm:grid-cols-2">
                  {(action.payouts ?? []).length > 0 && (
                    <div className="space-y-1 sm:col-span-2">
                      <p className="text-[13px] text-muted-foreground">{payExistingText(action.payouts ?? [], action.dividend.total_amount)}</p>
                      <Label htmlFor="cap-pay-payout">{t('field_payout_entry')}</Label>
                      <SettingsSelect
                        id="cap-pay-payout"
                        value={action.form.payout}
                        onChange={(e) => { setPreview(null); setAction({ ...action, form: { ...action.form, payout: e.target.value } }) }}
                      >
                        {(action.payouts ?? []).map((p) => (
                          <option key={p.journal_entry_id} value={p.journal_entry_id}>
                            {`${p.voucher} ${formatDate(p.entry_date)} ${formatCurrency(p.amount)}`}
                          </option>
                        ))}
                        <option value={NEW_PAYOUT}>{t('payout_book_new')}</option>
                      </SettingsSelect>
                    </div>
                  )}
                  {!linking && (
                    <>
                      <div className="space-y-1">
                        <Label htmlFor="cap-paid_on">{t('field_paid_on')}</Label>
                        <Input id="cap-paid_on" type="date" className="tabular-nums" value={action.form.paid_on} onChange={(e) => setAction({ ...action, form: { ...action.form, paid_on: e.target.value } })} />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="cap-bank_account">{t('field_bank_account')}</Label>
                        <Input id="cap-bank_account" inputMode="numeric" maxLength={4} className="tabular-nums" value={action.form.bank_account} onChange={(e) => setAction({ ...action, form: { ...action.form, bank_account: e.target.value } })} />
                      </div>
                    </>
                  )}
                </div>
              )}
              {previewBlock()}
            </div>
          )}
          {confirmFooter(() => setAction(null), (d) => void submitAction(d), action?.kind === 'pay' ? (linking ? t('pay_link_confirm') : t('pay_confirm')) : t('book_confirm'))}
        </DialogContent>
      </Dialog>

      {/* Cancel a booked or paid dividend: the stornos it posts. */}
      <Dialog open={Boolean(cancelling)} onOpenChange={(open) => (open ? null : setCancelling(null))}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('cancel_title')}</DialogTitle>
          </DialogHeader>
          {cancelling && (
            <div className="space-y-3 text-[13px]">
              {cancelling.reversals.length > 0 ? (
                <ul className="space-y-1">
                  {cancelling.reversals.map((r) => (
                    <li key={`${r.role}-${r.voucher}`} className="tabular-nums">
                      {t(r.role === 'payout' ? 'cancel_reverses_payout' : 'cancel_reverses_decision', { voucher: r.voucher, date: formatDate(r.entry_date) })}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>{t(cancelling.dividend.origin === 'ledger' ? 'cancel_ledger_record' : 'cancel_nothing_booked')}</p>
              )}
              <p className="text-muted-foreground">{t('cancel_leaves_ku31')}</p>
            </div>
          )}
          <DialogFooter>
            {dialogFailure ? <DialogFailure>{dialogFailure}</DialogFailure> : <DialogConsequence>{t('cancel_consequence')}</DialogConsequence>}
            <Button variant="ghost" onClick={() => setCancelling(null)} disabled={busy}>
              {tCommon('close')}
            </Button>
            <Button variant="destructive" onClick={() => void confirmCancel()} loading={busy}>
              {t('cancel_confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Aktieägartillskott. */}
      <Dialog open={Boolean(contributionForm)} onOpenChange={(open) => (open ? null : setContributionForm(null))}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('new_contribution')}</DialogTitle>
          </DialogHeader>
          {contributionForm && (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor="cap-contribution-kind">{t('field_contribution_kind')}</Label>
                  <SettingsSelect id="cap-contribution-kind" value={contributionForm.kind} onChange={(e) => setContributionForm({ ...contributionForm, kind: e.target.value })}>
                    <option value="contribution">{t('contribution_new')}</option>
                    <option value="repayment" disabled={villkorade.length === 0}>
                      {t('contribution_repayment')}
                    </option>
                  </SettingsSelect>
                </div>
                {contributionForm.kind === 'repayment' ? (
                  <>
                    <div className="space-y-1 sm:col-span-2">
                      <Label htmlFor="cap-repays">{t('field_repays')}</Label>
                      <SettingsSelect id="cap-repays" value={contributionForm.repays_contribution_id || 'none'} onChange={(e) => setContributionForm({ ...contributionForm, repays_contribution_id: e.target.value === 'none' ? '' : e.target.value })}>
                        <option value="none">{t('choose')}</option>
                        {villkorade.map((c) => (
                          <option key={c.shareholder_contribution_id} value={c.shareholder_contribution_id}>
                            {`${c.name}, ${formatDate(c.promised_on)}, ${formatCurrency(c.amount)}`}
                          </option>
                        ))}
                      </SettingsSelect>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="cap-repayment-decided_by">{t('field_decided_by')}</Label>
                      <SettingsSelect id="cap-repayment-decided_by" value={contributionForm.decided_by || 'arsstamma'} onChange={(e) => setContributionForm({ ...contributionForm, decided_by: e.target.value })}>
                        <option value="arsstamma">{t('decided_by_arsstamma')}</option>
                        <option value="extra_stamma">{t('decided_by_extra_stamma')}</option>
                      </SettingsSelect>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="cap-decided_on">{t('field_repayment_decided_on')}</Label>
                      <Input {...field(contributionForm, setContributionForm, 'decided_on')} type="date" className="tabular-nums" />
                    </div>
                  </>
                ) : (
                  <>
                    {partyPicker(contributionForm, setContributionForm, '', t('field_holder'))}
                    <div className="flex items-start gap-2 sm:col-span-2">
                      <Checkbox id="cap-conditional" checked={contributionForm.conditional === 'true'} onCheckedChange={(v) => setContributionForm({ ...contributionForm, conditional: v === true ? 'true' : '' })} />
                      <Label htmlFor="cap-conditional" className="text-[13px] font-normal leading-5">
                        {t('field_conditional')}
                      </Label>
                    </div>
                  </>
                )}
                <div className="space-y-1">
                  <Label htmlFor="cap-promised_on">{contributionForm.kind === 'repayment' ? t('field_paid_on') : t('field_promised_on')}</Label>
                  <Input {...field(contributionForm, setContributionForm, 'promised_on')} type="date" className="tabular-nums" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cap-amount">{t('field_amount')}</Label>
                  <Input {...field(contributionForm, setContributionForm, 'amount')} inputMode="decimal" className="tabular-nums" />
                </div>
                <div className="flex items-start gap-2 sm:col-span-2">
                  <Checkbox id="cap-already_booked" checked={contributionForm.already_booked === 'true'} onCheckedChange={(v) => {
                    setPreview(null)
                    // Booked before, so most often not today: the day is asked for instead of guessed.
                    const guessed = v === true && contributionForm.promised_on === todayIsoStockholm()
                    setContributionForm({ ...contributionForm, already_booked: v === true ? 'true' : '', ...(guessed ? { promised_on: '' } : {}) })
                  }} />
                  <Label htmlFor="cap-already_booked" className="text-[13px] font-normal leading-5">
                    {t('field_already_booked')}
                  </Label>
                </div>
                {contributionForm.already_booked !== 'true' && (
                  <div className="space-y-1">
                    <Label htmlFor="cap-counter_account">{t('field_counter_account')}</Label>
                    <Input {...field(contributionForm, setContributionForm, 'counter_account')} inputMode="numeric" maxLength={4} className="tabular-nums" aria-describedby="cap-counter_account-help" />
                    <p id="cap-counter_account-help" className="text-xs text-muted-foreground">{t('field_counter_account_help')}</p>
                  </div>
                )}
              </div>
              {previewBlock()}
            </div>
          )}
          {confirmFooter(() => setContributionForm(null), (d) => void submitContribution(d), t(contributionForm?.already_booked === 'true' ? 'contribution_register_confirm' : 'contribution_confirm'))}
        </DialogContent>
      </Dialog>

      <DestructiveConfirmDialog {...removeDialogProps} />

      {/* Nyemission, fondemission, minskning. */}
      <Dialog open={Boolean(changeForm)} onOpenChange={(open) => (open ? null : setChangeForm(null))}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('new_change')}</DialogTitle>
          </DialogHeader>
          {changeForm && (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="cap-change-kind">{t('field_change_kind')}</Label>
                  <SettingsSelect id="cap-change-kind" value={changeForm.kind} onChange={(e) => setChangeForm({ ...changeForm, kind: e.target.value })}>
                    {CAPITAL_CHANGE_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {t(`change_kind_${k}`)}
                      </option>
                    ))}
                  </SettingsSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cap-change-decided_by">{t('field_decided_by')}</Label>
                  <SettingsSelect id="cap-change-decided_by" value={changeForm.decided_by} onChange={(e) => setChangeForm({ ...changeForm, decided_by: e.target.value })}>
                    <option value="arsstamma">{t('decided_by_arsstamma')}</option>
                    <option value="extra_stamma">{t('decided_by_extra_stamma')}</option>
                    <option value="styrelse">{t('decided_by_styrelse')}</option>
                  </SettingsSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cap-decided_on">{t('field_decided_on')}</Label>
                  <Input {...field(changeForm, setChangeForm, 'decided_on')} type="date" className="tabular-nums" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cap-share_count">{t('field_share_count')}</Label>
                  <Input {...field(changeForm, setChangeForm, 'share_count')} inputMode="numeric" className="tabular-nums" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cap-share_capital_amount">{t('field_share_capital_amount')}</Label>
                  <Input {...field(changeForm, setChangeForm, 'share_capital_amount')} inputMode="decimal" className="tabular-nums" placeholder={t('share_capital_placeholder')} />
                </div>
                {changeForm.kind === 'nyemission' && (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor="cap-price_per_share">{t('field_price_per_share')}</Label>
                      <Input {...field(changeForm, setChangeForm, 'price_per_share')} inputMode="decimal" className="tabular-nums" />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="cap-premium_bound_amount">{t('field_premium_bound_amount')}</Label>
                      <Input {...field(changeForm, setChangeForm, 'premium_bound_amount')} inputMode="decimal" className="tabular-nums" placeholder="0" />
                    </div>
                    {changeForm.decided_by === 'styrelse' && (
                      <div className="space-y-1">
                        <Label htmlFor="cap-stamma_approved_on">{t('field_stamma_approved_on')}</Label>
                        <Input {...field(changeForm, setChangeForm, 'stamma_approved_on')} type="date" className="tabular-nums" />
                      </div>
                    )}
                    {partyPicker(changeForm, setChangeForm, 'allot_', t('field_subscriber'))}
                    <div className="space-y-1">
                      <Label htmlFor="cap-allot_count">{t('field_allot_count')}</Label>
                      <Input {...field(changeForm, setChangeForm, 'allot_count')} inputMode="numeric" className="tabular-nums" />
                    </div>
                  </>
                )}
                {changeForm.kind === 'fondemission' && (
                  <div className="space-y-1">
                    <Label htmlFor="cap-source_account">{t('field_source_account')}</Label>
                    <SettingsSelect id="cap-source_account" value={changeForm.source_account} onChange={(e) => setChangeForm({ ...changeForm, source_account: e.target.value })}>
                      {FONDEMISSION_SOURCE_ACCOUNTS.map((a) => (
                        <option key={a} value={a}>
                          {t(`fund_${a}`)}
                        </option>
                      ))}
                    </SettingsSelect>
                  </div>
                )}
                {changeForm.kind === 'minskning' && (
                  <div className="space-y-1">
                    <Label htmlFor="cap-purpose">{t('field_purpose')}</Label>
                    <SettingsSelect id="cap-purpose" value={changeForm.purpose} onChange={(e) => setChangeForm({ ...changeForm, purpose: e.target.value })}>
                      {MINSKNING_PURPOSES.map((p) => (
                        <option key={p} value={p}>
                          {t(`purpose_${p}`)}
                        </option>
                      ))}
                    </SettingsSelect>
                  </div>
                )}
              </div>
              {previewBlock()}
            </div>
          )}
          {confirmFooter(() => setChangeForm(null), (d) => void submitChange(d), t('change_confirm'))}
        </DialogContent>
      </Dialog>

      {/* Book a capital change: payment or registration. */}
      <Dialog open={Boolean(changeBook)} onOpenChange={(open) => (open ? null : setChangeBook(null))}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{changeBook?.form.step === 'payment' ? t('change_pay_action') : t('change_register_action')}</DialogTitle>
          </DialogHeader>
          {changeBook && (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="cap-change-date">{changeBook.form.step === 'payment' ? t('field_paid_on') : t('field_registered_on')}</Label>
                  <Input id="cap-change-date" type="date" className="tabular-nums" value={changeBook.form.date} onChange={(e) => setChangeBook({ ...changeBook, form: { ...changeBook.form, date: e.target.value } })} />
                </div>
                {changeBook.form.step === 'payment' && (
                  <div className="space-y-1">
                    <Label htmlFor="cap-change-bank">{t('field_bank_account')}</Label>
                    <Input id="cap-change-bank" inputMode="numeric" maxLength={4} className="tabular-nums" value={changeBook.form.bank_account} onChange={(e) => setChangeBook({ ...changeBook, form: { ...changeBook.form, bank_account: e.target.value } })} />
                  </div>
                )}
              </div>
              {previewBlock()}
            </div>
          )}
          {confirmFooter(() => setChangeBook(null), (d) => void submitChangeBook(d), t('book_confirm'))}
        </DialogContent>
      </Dialog>

      {/* Who received a dividend already in the ledger. */}
      <Dialog open={Boolean(ledger)} onOpenChange={(open) => (open ? null : setLedger(null))}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('ledger_title')}</DialogTitle>
          </DialogHeader>
          {ledger && (
            // Locked while a preview is on its way, so it never answers for fields changed since.
            <fieldset disabled={busy} className="min-w-0 space-y-4">
              <p className="text-[13px] text-muted-foreground">{t('ledger_intro', { year: ledger.form.year })}</p>
              {ledger.payouts.length === 0 ? (
                <p className="text-[13px]">{t('ledger_none')}</p>
              ) : (
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="cap-ledger-payout">{t('field_payout')}</Label>
                    <SettingsSelect
                      id="cap-ledger-payout"
                      value={ledger.form.payout || 'none'}
                      onChange={(e) => {
                        const payout = e.target.value === 'none' ? '' : e.target.value
                        setPreview(null)
                        setLedger({ ...ledger, form: { ...ledger.form, payout }, rows: suggestedLedgerRows(ledger.payouts, payout) })
                      }}
                    >
                      <option value="none">{t('choose')}</option>
                      {ledger.payouts.map((p) => (
                        <option key={p.journal_entry_id} value={p.journal_entry_id}>
                          {[p.voucher, formatDate(p.entry_date), formatCurrency(p.amount), payoutSource(p)].filter(Boolean).join(' ')}
                        </option>
                      ))}
                    </SettingsSelect>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="cap-ledger-decided_on">{t('field_decided_on')}</Label>
                    <Input id="cap-ledger-decided_on" type="date" className="tabular-nums" value={ledger.form.decided_on} onChange={(e) => { setPreview(null); setLedger({ ...ledger, form: { ...ledger.form, decided_on: e.target.value } }) }} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="cap-ledger-paid_on">{t('field_payment_date')}</Label>
                    <Input
                      id="cap-ledger-paid_on"
                      type="date"
                      className="tabular-nums"
                      value={ledgerFormPaymentDay(ledger.form, ledger.payouts)}
                      onChange={(e) => {
                        setPreview(null)
                        setLedger({ ...ledger, form: { ...ledger.form, paid_on: e.target.value } })
                      }}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground sm:col-span-2">{t('ledger_payment_date_hint')}</p>
                  {dueYear !== null && (
                    <div className="flex items-start gap-2 sm:col-span-2">
                      <Checkbox
                        id="cap-ledger-ku31-filed"
                        checked={ledger.form.ku31_filed === String(dueYear)}
                        onCheckedChange={(v) => setLedger({ ...ledger, form: { ...ledger.form, ku31_filed: v === true ? String(dueYear) : '' } })}
                      />
                      <Label htmlFor="cap-ledger-ku31-filed" className="text-[13px] font-normal leading-5">
                        {t('ledger_ku31_filed', { year: dueYear })}
                      </Label>
                    </div>
                  )}
                  {ledgerSplitNote(ledger)}
                  {ledger.rows.map((row, i) => (
                    <div key={i} className="grid gap-2 sm:col-span-2 sm:grid-cols-2">
                      {partyPicker(row, (next) => setLedger({ ...ledger, rows: ledger.rows.map((r, j) => (j === i ? next : r)) }), '', t('field_recipient'))}
                      <div className="space-y-1">
                        <Label htmlFor={`cap-ledger-amount-${i}`}>{t('field_amount')}</Label>
                        <Input
                          id={`cap-ledger-amount-${i}`}
                          inputMode="decimal"
                          className="tabular-nums"
                          value={row.amount ?? ''}
                          onChange={(e) => setLedger({ ...ledger, rows: ledger.rows.map((r, j) => (j === i ? { ...r, amount: e.target.value } : r)) })}
                        />
                        {ledger.rows.length > 1 && (
                          <button
                            type="button"
                            className={QUIET_LINK_CLASS}
                            onClick={() => {
                              setPreview(null)
                              setLedger({ ...ledger, rows: ledger.rows.filter((_, j) => j !== i) })
                            }}
                          >
                            {t('ledger_remove_recipient')}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  <button
                    type="button"
                    className={cn(QUIET_LINK_CLASS, 'justify-self-start')}
                    onClick={() => setLedger({ ...ledger, rows: [...ledger.rows, { party: '', name: '', amount: '' }] })}
                  >
                    {t('ledger_add_recipient')}
                  </button>
                </div>
              )}
              <p className="text-xs text-muted-foreground">{t('ledger_personnummer_hint')}</p>
              {previewBlock()}
            </fieldset>
          )}
          {confirmFooter(() => setLedger(null), (d) => void submitLedger(d), t('ledger_confirm'))}
        </DialogContent>
      </Dialog>
    </div>
  )
}
