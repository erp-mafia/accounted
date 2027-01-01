'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { AttnLine } from '@/components/ui/attn-line'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { parseAmountInput } from '@/lib/money'
import { earliestExecutionDateIso, latestExecutionDateIso } from '@/lib/payments/bank-days'
import { payingAccountName } from '@/lib/payments/paying-account-label'
import { formatCurrency, formatDate } from '@/lib/utils'
import { skattekontoBankAppQr, skattekontoPaymentQrDay } from '@/lib/payments/bank-app-qr'
import { BankAppQrDisclosure } from './BankAppQr'
import { BankIdSigningFlow, type SigningFlowStage } from './BankIdSigningFlow'
import { cancelAll, madeAgainWith, previewOfMore } from './next-step'
import { approvedOrders } from './approved-orders'
import { BankPaymentsAllowanceLine } from './BankPaymentsAllowance'
import { BankPaymentDialogFrame, useBankPaymentDialog } from './bank-payment-dialog'
import { LooksPaidLines } from './LooksPaidLines'
import { SkattekontoDuplicateLines } from './SkattekontoDuplicateLines'
import {
  approvePaymentOrders,
  cancelUnsentPaymentOrder,
  PaymentsClientError,
  PLUSGIRO_ACCOUNT_REQUIRED,
  prepareSkattekontoPayment,
  previewSkattekontoPayment,
  remainingBankPayments,
  ownerMustSignFor,
  signerKnownFor,
  type PaymentOrder,
  type SkattekontoPaymentPreview,
  type SkattekontoPaymentSourceInput,
} from './payments-client'

/** A declaration as the dialog names it: the source kind and its period label. */
type DeclarationRef = { source?: 'vat_declaration' | 'agi'; period?: string }

/**
 * Betala via banken for the skattekonto, from Skattekonto (Betalningsuppgifter)
 * or the Hem row Betala in till Skatteverket:
 *   preview: one screen. The account to pay from (the choice
 *            PayViaBankDialog offers, opening on the primary bank account:
 *            the skattekonto inbetalning is booked against it and the
 *            Skatteverket payment file pays from it; another pick gets one
 *            muted line saying so; at Nordea the company's PlusGiro account
 *            when the primary one pays no bankgiro number, and then the line
 *            says to book from that account's bank row), the amount (what
 *            the next charge lacks, or the debt, changeable), the payment day
 *            (the banking day before Skatteverket draws, or the earliest one
 *            for a debt, changeable) and the OCR
 *            number the money carries to bankgiro 5050-1055. Nothing is
 *            written: it is the server's dry run, and a day on or after the
 *            draw says Skatteverket charges interest. From an account that
 *            cannot pay it, all of it still stands for the bank's own app.
 *   sign:    one button creates the draft, approves it and starts the BankID
 *            signing at once, like a supplier payment. Unsigned, the payment
 *            stays under Betalningar for another signer.
 * A payment of the same amount made earlier for the declaration is named
 * before another is signed (possible_duplicate), also one that has not gone
 * out: a first attempt whose BankID never started or finished stays approved
 * under Betalningar, and a second one would add to it on its own day or pay
 * again on another. So is one made in the online bank, by its bank row
 * (looks_paid): the signing starts here, past the warnings of Betalningar.
 * Nothing books the debit when it arrives: the bank row is
 * booked the normal way.
 *
 * Opened from a filed declaration (the momsdeklaration's step 4, the salary
 * run's tax payment), the dialog pays what that declaration asks for by its
 * due date instead of the next charge, and shows the synced saldo beside it
 * without netting it. When another declaration is due the same day (moms and
 * AGI on the 12th), it lists it and offers to pay everything due that day as
 * one payment (source due_date): one skattekonto payment is open at a time,
 * so paying them one by one would replace the first draft.
 */

type Phase = 'preview' | 'sign'

/** Refusals the dialog shows as a line where the person can act, not as a toast. */
const INLINE_REFUSALS: ReadonlySet<string> = new Set([
  'SKATTEKONTO_PAYMENT_ALREADY_IN_PAYMENT',
  'SKATTEKONTO_PAYMENT_NOTHING_DUE',
  'SKATTEKONTO_PAYMENT_OCR_MISSING',
  'PAYMENT_DATE_TOO_FAR_AHEAD',
  PLUSGIRO_ACCOUNT_REQUIRED,
])

/** How long typing in the amount waits before the preview is asked again. */
const AMOUNT_DEBOUNCE_MS = 400

const AMOUNT_INPUT_FORMAT = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function inlineRefusalOf(error: unknown): string | null {
  return error instanceof PaymentsClientError && error.code && INLINE_REFUSALS.has(error.code) ? error.code : null
}

/** Why a declaration asks for nothing (details.reason of SKATTEKONTO_PAYMENT_NOTHING_DUE). */
const NOTHING_DUE_REASONS = [
  'refund',
  'zero',
  'already_paid',
  'period_not_ended',
  // A day (source due_date) with no declaration due, or none that asks for a payment.
  'no_declaration',
  'nothing_payable',
] as const
type NothingDueReason = (typeof NOTHING_DUE_REASONS)[number]

/** The payment as the server worked it out, where only the account stands in its way (details.payment): to pay in the bank's own app. */
function refusedPaymentOf(error: unknown): SkattekontoPaymentPreview | null {
  if (!(error instanceof PaymentsClientError)) return null
  return (error.body as { error?: { details?: { payment?: SkattekontoPaymentPreview } } } | null)?.error?.details?.payment ?? null
}

function nothingDueReasonOf(error: unknown): NothingDueReason | null {
  if (!(error instanceof PaymentsClientError)) return null
  const reason = (error.body as { error?: { details?: { reason?: unknown } } } | null)?.error?.details?.reason
  return NOTHING_DUE_REASONS.find((r) => r === reason) ?? null
}

interface PaySkattekontoViaBankDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Called when the dialog closes after anything changed (a draft made, approved or sent to the bank). */
  onDone?: () => void
  /** The declaration paid; omitted, what Hem asks for: the next charge, or a debt. */
  source?: SkattekontoPaymentSourceInput | null
  /** How the page names the declaration's period (e.g. Kvartal 3 2026); the period key otherwise. */
  sourceLabel?: string
}

export default function PaySkattekontoViaBankDialog({ open, onOpenChange, onDone, source = null, sourceLabel }: PaySkattekontoViaBankDialogProps) {
  const t = useTranslations('skattekonto_bank_payment')
  const tb = useTranslations('bank_payments')
  const bank = useBankPaymentDialog(open, { preferPrimary: true, toGiro: true })
  const { availability, usage, accountId, account, payableAccounts, primaryAccount, rememberAccount, accountRefusal, refuseAccount, fail } = bank

  const [phase, setPhase] = useState<Phase>('preview')
  /** What the person typed in the amount field; until they type, it shows the preview's amount. */
  const [amountText, setAmountText] = useState('')
  const [amountTouched, setAmountTouched] = useState(false)
  /** The amount the preview is asked for; null leaves it to the server (what the next charge lacks, or the debt). */
  const [amount, setAmount] = useState<number | null>(null)
  /** '' leaves the day to the server (the banking day before the draw). */
  const [executionDate, setExecutionDate] = useState('')
  /** The day of a payment nobody signed, which the one made instead of it keeps until the person picks another (madeAgainWith). */
  const [keptDay, setKeptDay] = useState<string | null>(null)
  /** What the payment nobody signed was to pay, when more than this dialog asked for was in it (merges_into). */
  const [withEarlier, setWithEarlier] = useState<number | null>(null)
  const [preview, setPreview] = useState<SkattekontoPaymentPreview | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const [nothingDueReason, setNothingDueReason] = useState<NothingDueReason | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [order, setOrder] = useState<PaymentOrder | null>(null)
  const [signingStage, setSigningStage] = useState<SigningFlowStage>('method')
  /** Betala allt som förfaller: the day whose declarations are paid instead of the one the dialog opened with. */
  const [payAllDue, setPayAllDue] = useState<string | null>(null)
  const changed = useRef(false)
  /** One per payment, from its first press on: pressed again after a lost answer or a failed approval, the same payment is given back, never added to. */
  const paymentKey = useRef('')
  /** The payment is more than the screen said when it was pressed (showMore). */
  const [grown, setGrown] = useState(false)
  const paying: SkattekontoPaymentSourceInput | null = payAllDue ? { source: 'due_date', due_date: payAllDue } : source

  // What the person types becomes the amount asked for after a pause. An
  // untouched (or emptied) field leaves the amount to the server and shows it.
  const typedAmount = amountTouched ? parseAmountInput(amountText) : null
  const amountInvalid = amountTouched && !(typedAmount !== null && typedAmount > 0)
  useEffect(() => {
    if (amountInvalid) return
    const handle = setTimeout(() => setAmount(typedAmount), AMOUNT_DEBOUNCE_MS)
    return () => clearTimeout(handle)
  }, [typedAmount, amountInvalid])
  const amountShown = amountTouched ? amountText : preview ? AMOUNT_INPUT_FORMAT.format(preview.amount) : ''

  // The source as a value the effect below can compare: a page passes a new
  // object on every render.
  const sourceKey = paying ? JSON.stringify(paying) : ''

  /** Pay everything due on `day` (null: back to the declaration the dialog opened with); the amount follows the new preview. */
  function payAllDueOn(day: string | null) {
    setPayAllDue(day)
    setAmountTouched(false)
    setAmountText('')
    setAmount(null)
  }

  // The preview follows the account, the amount and the day: a dry run on the
  // server, every rule, nothing written.
  useEffect(() => {
    if (!open || !accountId || phase !== 'preview') return
    let cancelled = false
    setPreviewing(true)
    const named = sourceKey ? (JSON.parse(sourceKey) as SkattekontoPaymentSourceInput) : null
    previewSkattekontoPayment({ cashAccountId: accountId, amount, executionDate: executionDate || keptDay, source: named })
      .then((data) => {
        if (cancelled) return
        paymentKey.current = ''
        setGrown(false)
        setPreview(data)
        setRefusal(null)
        setNothingDueReason(null)
      })
      .catch((error) => {
        if (cancelled) return
        setPreview(refusedPaymentOf(error))
        refuseAccount(error)
        const code = inlineRefusalOf(error)
        if (code) {
          setRefusal(code)
          setNothingDueReason(nothingDueReasonOf(error))
        } else fail(tb('preview_failed_title'), error)
      })
      .finally(() => {
        if (!cancelled) setPreviewing(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, accountId, amount, executionDate, keptDay, phase, sourceKey, refuseAccount, fail, tb])

  const overCap = usage !== null && remainingBankPayments(usage) < 1
  const signable = preview !== null && refusal !== PLUSGIRO_ACCOUNT_REQUIRED
  // Signing pays exactly what the preview showed: never while the field says another amount.
  const inSync = preview !== null && (typedAmount === null || typedAmount === preview.amount)
  const late = preview?.warnings.find((w) => w.code === 'late')
  const notFiled = preview?.warnings.filter((w) => w.code === 'not_filed') ?? []
  // Every payment of the same amount, those the bank pays first (the server's order).
  const duplicates = preview?.warnings.filter((w) => w.code === 'possible_duplicate') ?? []
  // What a bank row says is paid already, each amount as a payment of its own.
  const looksPaid = (preview?.looks_paid ?? []).map(({ amount: paid, signs }) => ({ id: String(paid), payee_name: preview?.payee.name ?? '', amount: paid, looks_paid: signs }))
  const paidBefore = duplicates.length > 0 || looksPaid.length > 0
  const sameDay = payAllDue ? undefined : preview?.warnings.find((w) => w.code === 'same_due_date_parts')
  const combined = preview?.combined ?? null
  // With every declaration due on a day, the parts list says what is paid.
  const declared = combined ? null : (preview?.source ?? null)
  const declaredPeriod = sourceLabel ?? declared?.tax_period ?? ''
  const partName = (part: DeclarationRef) =>
    t(part.source === 'agi' ? 'part_agi' : 'part_vat', { period: part.period ?? '' })
  // The not_filed lines step back for a late day or a payment that went out, as they always did.
  const duplicateExecuted = duplicates.some((w) => !w.status || w.status === 'executed')
  const lateLine = late ? t('late', { date: formatDate(late.due ?? preview?.due?.date ?? '') }) : null
  const mergesInto = signable ? preview.merges_into : undefined
  const mergeLine = mergesInto
    ? t('merges_into', {
        amount: formatCurrency(mergesInto.amount),
        date: formatDate(preview?.requested_execution_date ?? ''),
        total: formatCurrency(mergesInto.total),
      })
    : null

  /** Said as the attention line when it is more than the screen said when it was pressed, or when what it is added to is this dialog's own, left behind. */
  const grownLine = grown || (order !== null && mergesInto?.payment_order_id === order.id) ? mergeLine : null

  /** Skatteverket's bankgiro needs no confirmation of the payee: the signature is the approval. */
  async function approve(made: PaymentOrder, asked: number): Promise<PaymentOrder> {
    // Approved already when only the answer to an earlier press was lost.
    if (made.status === 'approved') return made
    try {
      const { approved } = await approvePaymentOrders({ orderIds: [made.id], confirmedPayeeInvoiceIds: [] })
      return approvedOrders([made], approved)[0] ?? made
    } catch (error) {
      // The day's next payment, from another account or in a dialog opened again, would be added to a draft left
      // behind. One with somebody else's payment in it, from before or added since, is not this dialog's to cancel.
      const own = Number(made.amount)
      if (own <= asked) await cancelUnsentPaymentOrder(made.id, own).then(() => { paymentKey.current = '' }, () => {})
      throw error
    }
  }

  /** Shows a total that is more than the screen said, and answers whether it was: pressed again, it is signed as shown. */
  function showMore(...read: Parameters<typeof previewOfMore>): boolean {
    const more = previewOfMore(...read)
    if (!more) return false
    setPreview(more)
    setGrown(true)
    return true
  }

  async function signNow() {
    if (!preview) return
    setBusy(true)
    try {
      rememberAccount()
      const payment = { cashAccountId: accountId, amount: preview.amount, executionDate: preview.requested_execution_date, source: paying }
      if (!paymentKey.current) {
        // Read again before anything is written: whoever sees that the total has grown, and leaves, has added to nobody's payment.
        const now = await previewSkattekontoPayment(payment)
        const other = now.merges_into
        if (other && showMore(preview, { id: other.payment_order_id, status: other.status, amount: other.total }, now)) return
        paymentKey.current = crypto.randomUUID()
      }
      const prepared = await prepareSkattekontoPayment({ ...payment, idempotencyKey: paymentKey.current })
      const made = prepared.order
      changed.current = true
      setOrder(made)
      if (showMore(preview, made, prepared)) return
      // A Northmill signing starts only on an approved order: the flow is given the status the approval left.
      setOrder(await approve(made, preview.amount))
      setPhase('sign')
    } catch (error) {
      const code = inlineRefusalOf(error)
      if (code) {
        setPreview(refusedPaymentOf(error))
        refuseAccount(error)
        setRefusal(code)
      } else {
        fail(t('prepare_failed_title'), error)
      }
    } finally {
      setBusy(false)
    }
  }

  /** Back to the first screen, for all that the payment nobody signed was to pay: another payment of the same day may have been in it (merges_into), or added to it since. */
  async function payFromAnotherAccount(letGo: string[]) {
    const [cancelled] = await cancelAll(letGo)
    if (order) {
      const again = madeAgainWith(order, cancelled, preview?.amount)
      setKeptDay(again.day)
      if (again.amount !== null) {
        setWithEarlier(again.amount)
        setAmountTouched(true)
        setAmountText(AMOUNT_INPUT_FORMAT.format(again.amount))
        setAmount(again.amount)
      }
    }
    setSigningStage('method')
    setPhase('preview')
  }

  return (
    <BankPaymentDialogFrame
      messages="skattekonto_bank_payment"
      setup={bank}
      phase={phase}
      signingStage={signingStage}
      open={open}
      onOpenChange={onOpenChange}
      onDone={onDone}
      changed={changed}
      action={
        signable && (
          <Button onClick={signNow} loading={busy} disabled={busy || previewing || !accountId || !inSync || amountInvalid || overCap}>
            {tb('sign_now', { count: 1 })}
          </Button>
        )
      }
      signing={(closeButton) =>
        availability &&
        order && (
          <BankIdSigningFlow
            // provider decides the flow: a Northmill order signs at Northmill (BankIdSigningFlow), never through Open Payments.
            orders={[{ id: order.id, provider: order.provider, status: order.status, execution_date: order.requested_execution_date, transfer_snapshot: order.transfer_snapshot, payee_name: order.payee_name, amount: Number(order.amount), currency: order.currency }]}
            signerKnown={signerKnownFor(availability, accountId)}
            signerRemembered={availability.signer_remembered}
            ownerMustSign={ownerMustSignFor(availability, accountId)}
            bankName={account?.bank_name ?? null}
            closeButton={closeButton}
            onStageChange={setSigningStage}
            onOtherAccount={payableAccounts.length > 1 ? payFromAnotherAccount : undefined}
            autoStart
          />
        )
      }
    >
      <p className="text-[13px]">{t('destination')}</p>
      {/* Paid from another account than the inbetalning is booked against, the bank and the books part ways: said, not
          refused. Where that account cannot pay it, the line says how they are kept together instead. */}
      {primaryAccount && account && account.id !== primaryAccount.id && (
        <p data-ph-mask="" className="text-xs text-muted-foreground">
          {primaryAccount.giro_account_id === undefined
            ? t('account_not_booked', { account: payingAccountName(primaryAccount) })
            : t('book_from_bank_row', { account: payingAccountName(account), primary: payingAccountName(primaryAccount) })}
        </p>
      )}

      <dl className="space-y-3 text-[13px]">
        <div className="flex items-baseline justify-between gap-4">
          <dt className="text-muted-foreground">{t('ocr_label')}</dt>
          <dd className="font-medium tabular-nums">
            {preview ? preview.reference.value : previewing ? <Skeleton className="h-4 w-32" /> : null}
          </dd>
        </div>
        <div className="flex items-center justify-between gap-4">
          <dt>
            <label htmlFor="skattekonto-payment-amount" className="text-muted-foreground">
              {t('amount_label')}
            </label>
          </dt>
          <dd>
            <Input
              id="skattekonto-payment-amount"
              inputMode="decimal"
              value={amountShown}
              onChange={(e) => {
                setAmountText(e.target.value)
                setAmountTouched(e.target.value.trim() !== '')
              }}
              aria-invalid={amountInvalid || undefined}
              className="h-8 w-[160px] text-right tabular-nums"
            />
          </dd>
        </div>
        <div className="flex items-center justify-between gap-4">
          <dt>
            <label htmlFor="skattekonto-payment-date" className="text-muted-foreground">
              {t('date_label')}
            </label>
          </dt>
          <dd>
            <Input
              id="skattekonto-payment-date"
              type="date"
              min={preview?.earliest_execution_date ?? earliestExecutionDateIso(todayIsoStockholm())}
              max={latestExecutionDateIso(todayIsoStockholm())}
              value={executionDate || preview?.requested_execution_date || keptDay || ''}
              onChange={(e) => setExecutionDate(e.target.value)}
              className="h-8 w-[160px] tabular-nums"
            />
          </dd>
        </div>
      </dl>

      {amountInvalid && <p className="text-xs text-destructive">{t('amount_invalid')}</p>}
      {withEarlier !== null && typedAmount === withEarlier && <p className="text-xs text-muted-foreground">{t('amount_with_earlier')}</p>}
      {declared && (
        <p className="text-xs text-muted-foreground">
          {t(declared.kind === 'agi' ? 'source_agi' : 'source_vat', {
            period: declaredPeriod,
            amount: formatCurrency(declared.declared),
          })}
          {declared.due_date && <> {t('source_due', { date: formatDate(declared.due_date) })}</>}
        </p>
      )}
      {sameDay?.due && (
        <div className="space-y-2 text-xs text-muted-foreground">
          <p>{t('same_due_date_parts', { date: formatDate(sameDay.due) })}</p>
          <ul className="space-y-1">
            {(sameDay.parts ?? []).map((part) => (
              <li key={`${part.source}-${part.period}`} className="flex justify-between gap-4">
                <span>{partName(part)}</span>
                <span className="tabular-nums">{formatCurrency(part.amount)}</span>
              </li>
            ))}
          </ul>
          <Button variant="outline" onClick={() => payAllDueOn(sameDay.due ?? null)}>
            {t('pay_all_due', { date: formatDate(sameDay.due), amount: formatCurrency(sameDay.total ?? 0) })}
          </Button>
        </div>
      )}
      {combined && (
        <div className="space-y-2 text-xs text-muted-foreground">
          <p>{t('combined_title', { date: formatDate(combined.due_date) })}</p>
          {combined.components.length > 0 && (
            <ul className="space-y-1">
              {combined.components.map((part) => (
                <li key={`${part.source}-${part.period}`} className="flex justify-between gap-4">
                  <span>{partName(part)}</span>
                  <span className="tabular-nums">{formatCurrency(part.amount)}</span>
                </li>
              ))}
            </ul>
          )}
          {combined.excluded.map((part) => (
            <p key={`${part.source}-${part.period}`}>
              {t(`excluded_${part.reason}`, { name: partName(part), amount: formatCurrency(part.declared) })}
            </p>
          ))}
          {payAllDue && source && (
            <button type="button" className="underline underline-offset-[3px] hover:opacity-80" onClick={() => payAllDueOn(null)}>
              {t('pay_only_this')}
            </button>
          )}
        </div>
      )}
      {preview?.balance && (
        <p className="text-xs text-muted-foreground">{t('balance_info', { saldo: formatCurrency(preview.balance.saldo) })}</p>
      )}
      {preview?.due && (
        <p className="text-xs text-muted-foreground">
          {preview.due.kind === 'negative_balance'
            ? t('due_hint_negative', { missing: formatCurrency(preview.due.amount) })
            : t('due_hint', {
                date: formatDate(preview.due.date),
                charge: formatCurrency(preview.due.charge),
                missing: formatCurrency(preview.due.amount),
              })}
        </p>
      )}
      {preview?.date_moved_from && (
        <p className="text-xs text-muted-foreground">{t('date_moved', { from: formatDate(preview.date_moved_from) })}</p>
      )}
      {/* None of these hides another: a total that has grown, and a payment that may already pay the declaration, from here or by its bank row. A late day follows them as a quiet line. */}
      {grownLine && <AttnLine>{grownLine}</AttnLine>}
      <SkattekontoDuplicateLines warnings={duplicates} />
      <LooksPaidLines payments={looksPaid} />
      {lateLine && (grownLine || paidBefore ? <p className="text-xs text-muted-foreground">{lateLine}</p> : <AttnLine>{lateLine}</AttnLine>)}
      {!late &&
        !duplicateExecuted &&
        notFiled.map((w) => (
          <p key={`${w.source ?? 'source'}-${w.period ?? ''}`} className="text-xs text-muted-foreground">
            {w.period ? t('not_filed_part', { name: partName(w) }) : t('not_filed')}
          </p>
        ))}

      {refusal === 'SKATTEKONTO_PAYMENT_ALREADY_IN_PAYMENT' && (
        <AttnLine action={{ label: tb('open_payments_page'), href: '/payments' }}>{t('already_in_payment')}</AttnLine>
      )}
      {refusal === 'SKATTEKONTO_PAYMENT_NOTHING_DUE' && (
        <p className="text-xs text-muted-foreground">
          {nothingDueReason ? t(`nothing_due_${nothingDueReason}`) : t('nothing_due')}
        </p>
      )}
      {refusal === 'SKATTEKONTO_PAYMENT_OCR_MISSING' && <AttnLine>{t('ocr_missing')}</AttnLine>}
      {refusal === 'PAYMENT_DATE_TOO_FAR_AHEAD' && <AttnLine>{t('date_too_far_ahead')}</AttnLine>}
      {refusal === PLUSGIRO_ACCOUNT_REQUIRED && accountRefusal && (
        <AttnLine>
          <span data-ph-mask="">{accountRefusal}</span>
        </AttnLine>
      )}

      {/* The bank app instead of the connection: the same OCR and amount, scanned and approved in the app. The
          day is the connection's, except where the connection can only pay late: a bank app still pays in time
          then (skattekontoPaymentQrDay). */}
      {preview && inSync && (
        <BankAppQrDisclosure
          qr={skattekontoBankAppQr({
            ocr: preview.reference.value,
            amount: preview.amount,
            date: skattekontoPaymentQrDay({
              paymentDay: preview.requested_execution_date,
              lateDue: late?.due,
              picked: executionDate !== '',
              today: todayIsoStockholm(),
            }),
          })}
        />
      )}

      {signable && (
        <>
          {mergeLine && !grownLine && <p className="text-xs text-muted-foreground">{mergeLine}</p>}
          <p className="text-xs text-muted-foreground">{t('sign_hint')}</p>
          <BankPaymentsAllowanceLine usage={usage} count={1} canRequest onIncluded={bank.raiseIncluded} onOpened={bank.chargeOpened} />
        </>
      )}
    </BankPaymentDialogFrame>
  )
}
