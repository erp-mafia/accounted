'use client'

import { useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogDescription, DialogFailure, DialogFooter, DialogHeader, DialogTitle, useDialogFailure } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { formatDate } from '@/lib/utils'
import { defaultPaymentAccount, PaymentAccountPicker, rememberAccountPaidFrom } from './PaymentAccountPicker'
import { primaryPaymentAccount } from './payment-account-choice'
import { PaymentsVerificationLine } from './PaymentsVerificationLine'
import type { SigningFlowStage } from './BankIdSigningFlow'
import {
  fetchBankPaymentsUsage,
  fetchPaymentsAvailability,
  paymentReadinessFor,
  PaymentsClientError,
  PLUSGIRO_ACCOUNT_REQUIRED,
  withIncludedPayments,
  type BankPaymentsUsage,
  type PayableAccount,
  type PaymentsAvailability,
} from './payments-client'

/**
 * What every Betala via banken dialog reads when it opens (supplier invoices,
 * the skattekonto, a salary run): whether bank payments are on, the payable
 * accounts with one picked (defaultPaymentAccount), this month's payments
 * against the cap, the company's verification where the picked account needs
 * it, and a toast for a failure in the person's language. One place, so the
 * dialogs cannot drift apart on any of it.
 *
 * preferredAccountId is the account the dialog should open on while it can
 * pay: a salary run passes the account its verifikat credits, so the
 * salaries leave from the account the books say they leave from (PH 220).
 * It may arrive after the accounts; until the person picks one in the
 * picker, the default follows it. preferPrimary prefers the company's primary
 * bank account (primaryAccount) instead: the skattekonto payment, whose
 * inbetalning is booked against it, and supplier invoices, whose payment file
 * pays from it. toGiro says the payment goes to a
 * bankgiro or plusgiro number, which Nordea takes only from the company's
 * PlusGiro account: the default is then that one.
 */
export function useBankPaymentDialog(
  open: boolean,
  { preferredAccountId = null, preferPrimary = false, toGiro = false }: { preferredAccountId?: string | null; preferPrimary?: boolean; toGiro?: boolean } = {},
) {
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [availability, setAvailability] = useState<PaymentsAvailability | null>(null)
  /** This month's bank payments against the cap; null until read (informational, the server decides). */
  const [usage, setUsage] = useState<BankPaymentsUsage | null>(null)
  /** The account the person picked in the picker; null while the dialog's default stands. */
  const [picked, setPicked] = useState<string | null>(null)
  /** The last account the server refused because Nordea pays no giro number from it, and its words. */
  const [refused, setRefused] = useState<{ accountId: string; text: string } | null>(null)

  /** A failure in the person's language. */
  const messageOf = useCallback(
    (error: unknown) => getErrorMessage(error instanceof PaymentsClientError ? error.body : null, { locale }),
    [locale],
  )
  const fail = useCallback(
    (title: string, error: unknown) => {
      toast({ title, description: messageOf(error), variant: 'destructive' })
    },
    [messageOf, toast],
  )

  useEffect(() => {
    if (!open) return
    let cancelled = false
    fetchPaymentsAvailability()
      .then((data) => {
        if (cancelled) return
        setAvailability(data)
        // Each opening starts from the default again, as when it was picked here.
        setPicked(null)
        if (data.available) {
          fetchBankPaymentsUsage().then(
            (u) => {
              if (!cancelled) setUsage(u)
            },
            () => {
              // Without the counter the dialog stands; a signing past the cap is refused with the numbers.
            },
          )
        }
      })
      .catch(() => {
        if (!cancelled) setAvailability({ available: false, reason: null, provider: null, accounts: [], signer_known: false })
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const payableAccounts = useMemo(() => availability?.accounts.filter((a) => a.payable) ?? [], [availability])
  /** The company's primary bank account, payable or not; null when none is marked. */
  const primaryAccount = useMemo(() => primaryPaymentAccount(availability?.accounts ?? []), [availability])
  const preferred = preferredAccountId ?? (preferPrimary ? (primaryAccount?.id ?? null) : null)
  const defaultAccountId = useMemo(
    () => defaultPaymentAccount(payableAccounts, preferred, toGiro)?.id ?? '',
    [payableAccounts, preferred, toGiro],
  )
  const accountId = picked && payableAccounts.some((a) => a.id === picked) ? picked : defaultAccountId
  const setAccountId = useCallback((id: string) => setPicked(id), [])
  const rememberAccount = useCallback(
    () => rememberAccountPaidFrom(payableAccounts, accountId, picked, preferred),
    [payableAccounts, accountId, picked, preferred],
  )
  // The server names the account to pay from instead, so its words are shown where the account is picked, and only
  // while the account they are about is the one chosen.
  const accountRefusal = refused?.accountId === accountId ? refused.text : null
  /** Keeps the error's words when it is that refusal of the account chosen, and drops them when it is another; whether it was. */
  const refuseAccount = useCallback(
    (error: unknown): boolean => {
      const isAccountRefusal = error instanceof PaymentsClientError && error.code === PLUSGIRO_ACCOUNT_REQUIRED
      setRefused(isAccountRefusal ? { accountId, text: messageOf(error) } : null)
      return isAccountRefusal
    },
    [accountId, messageOf],
  )
  const account = payableAccounts.find((a) => a.id === accountId) ?? null
  // With no payable account, a bank the provider does not pay from is named
  // instead of the IBAN requirement it already meets (crm#1424).
  const unsupportedBank = availability?.accounts.find((a) => a.reason === 'bank_not_supported' && a.bank_name)?.bank_name ?? null
  // The company's verification, where a payment from this account needs it:
  // said on the first screen, with the step that starts it.
  const readiness = availability && account ? paymentReadinessFor(availability, account) : null
  const verificationLine =
    availability?.verification && (readiness === 'verification_needed' || readiness === 'verification_pending') ? (
      <PaymentsVerificationLine verification={availability.verification} />
    ) : null

  // Packs bought from the allowance line raise the cap now: the counter and
  // the over-the-cap gate follow without a second read.
  const raiseIncluded = useCallback((included: number) => setUsage((current) => withIncludedPayments(current, included)), [])
  // The charge opened from the allowance line: the server's usage after it replaces the read one.
  const chargeOpened = useCallback((next: BankPaymentsUsage | null) => {
    if (next) setUsage(next)
  }, [])
  return { availability, usage, raiseIncluded, chargeOpened, accountId, setAccountId, payableAccounts, account, primaryAccount, unsupportedBank, readiness, verificationLine, rememberAccount, accountRefusal, refuseAccount, fail, messageOf }
}

/**
 * Creating the draft of a one-form payment dialog (Ny betalning, utlägg via
 * banken): the account remembered, a toast that names a payment day the bank
 * moved, the page told and the dialog closed; a refusal said in the
 * dialog's footer (`failure`, for DraftPaymentDialogFrame) in the person's
 * language, cleared as the dialog opens again. The dialog's messages hold
 * created_title, created_description, date_moved and create_failed_title.
 */
export function useDraftPaymentCreate(
  messages: 'manual_payment' | 'expense_bank_payment',
  setup: Pick<BankPaymentDialogSetup, 'rememberAccount' | 'messageOf'>,
  { open, onCreated, onOpenChange }: { open: boolean; onCreated: () => void; onOpenChange: (open: boolean) => void },
) {
  const tDialog = useTranslations(messages)
  const { toast } = useToast()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useDialogFailure(open)
  const { rememberAccount, messageOf } = setup
  const create = useCallback(
    async (prepare: () => Promise<{ warnings: Array<{ code: 'date_moved'; from: string; to: string }> }>) => {
      setBusy(true)
      setFailure(null)
      try {
        const prepared = await prepare()
        rememberAccount()
        const moved = prepared.warnings.find((w) => w.code === 'date_moved')
        toast({
          title: tDialog('created_title'),
          description: moved ? `${tDialog('created_description')} ${tDialog('date_moved', { date: formatDate(moved.to) })}` : tDialog('created_description'),
        })
        onCreated()
        onOpenChange(false)
      } catch (error) {
        setFailure(`${tDialog('create_failed_title')}: ${messageOf(error)}`)
      } finally {
        setBusy(false)
      }
    },
    [tDialog, toast, rememberAccount, messageOf, setFailure, onCreated, onOpenChange],
  )
  return { busy, create, failure }
}

/**
 * The frame of a one-form payment dialog (Ny betalning, utlägg via banken):
 * title and description, the form behind the account gate, and Avbryt and
 * Skapa betalning (title, description, cancel and create in the dialog's own
 * messages). While the draft is being created the dialog stays open: a
 * dismissal then would let a form opened again meet the first one's answer.
 * The create closes it itself when it succeeds.
 */
export function DraftPaymentDialogFrame({
  messages,
  open,
  onOpenChange,
  setup,
  busy,
  ready,
  onCreate,
  failure = null,
  children,
}: {
  messages: 'manual_payment' | 'expense_bank_payment'
  open: boolean
  onOpenChange: (open: boolean) => void
  setup: Pick<BankPaymentDialogSetup, 'availability' | 'payableAccounts' | 'unsupportedBank'>
  busy: boolean
  ready: boolean
  onCreate: () => void
  /** Why the last create was refused (useDraftPaymentCreate's `failure`), said in the footer. */
  failure?: string | null
  children: ReactNode
}) {
  const tDialog = useTranslations(messages)
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{tDialog('title')}</DialogTitle>
          <DialogDescription>{tDialog('description')}</DialogDescription>
        </DialogHeader>
        <BankPaymentAccountGate availability={setup.availability} payableAccounts={setup.payableAccounts} unsupportedBank={setup.unsupportedBank}>
          <div className="space-y-4 text-[13px]">{children}</div>
        </BankPaymentAccountGate>
        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            {tDialog('cancel')}
          </Button>
          <Button onClick={onCreate} disabled={!ready || busy} loading={busy}>
            {tDialog('create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The first screen of a Betala via banken dialog until an account can pay:
 * loading, bank payments switched off, or no payable account (naming a bank
 * the provider does not pay from). The dialog's own content once one can.
 */
export function BankPaymentAccountGate({
  availability,
  payableAccounts,
  unsupportedBank,
  children,
}: {
  availability: PaymentsAvailability | null
  payableAccounts: PayableAccount[]
  unsupportedBank: string | null
  children: ReactNode
}) {
  const t = useTranslations('bank_payments')
  if (!availability) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-9 w-full" />
      </div>
    )
  }
  if (!availability.available) return <AttnLine>{t('unavailable')}</AttnLine>
  if (payableAccounts.length === 0) {
    // An account whose bank cannot be told meets the IBAN requirement already: the
    // line says the bank is the obstacle, not the account (crm#2071).
    // A bank that is not supported wins over one that cannot be told, named when
    // a connection gives the name and unnamed for an account typed in by hand.
    const bankNotSupported = availability.accounts.some((a) => a.reason === 'bank_not_supported')
    const bankUnknown = availability.accounts.some((a) => a.reason === 'bank_unknown')
    const line = unsupportedBank
      ? t('account_none_bank_not_supported', { bank: unsupportedBank })
      : bankNotSupported
        ? t('account_none_bank_not_supported_unnamed')
        : bankUnknown
          ? t('account_none_bank_unknown')
          : t('account_none')
    return <AttnLine>{line}</AttnLine>
  }
  return <>{children}</>
}

/** What useBankPaymentDialog answers: the dialog's account, availability and allowance. */
export type BankPaymentDialogSetup = ReturnType<typeof useBankPaymentDialog>

/**
 * A one-screen Betala via banken dialog (the skattekonto, a salary run): the
 * title by where it stands (title, title_sign, title_done in the dialog's own
 * messages); the preview, behind the account gate, opening with the
 * company's verification and the account to pay from, its footer the close
 * button and the dialog's action; then the BankID signing. Closing tells the
 * page when anything changed (drafts made, approved or sent to the bank) so
 * it reloads.
 */
export function BankPaymentDialogFrame({
  messages,
  open,
  onOpenChange,
  onDone,
  changed,
  phase,
  signingStage,
  setup,
  action,
  signing,
  children,
}: {
  messages: 'skattekonto_bank_payment' | 'salary_bank_payment'
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone?: () => void
  changed: RefObject<boolean>
  phase: 'preview' | 'sign'
  signingStage: SigningFlowStage
  setup: BankPaymentDialogSetup
  /** The preview's primary button, beside the close button. */
  action: ReactNode
  /** The signing step, given the close button for its last screen. */
  signing: (closeButton: ReactNode) => ReactNode
  /** The preview, below the account picker. */
  children: ReactNode
}) {
  const t = useTranslations(messages)
  const tb = useTranslations('bank_payments')
  const done = phase === 'sign' && signingStage === 'done'
  // Nothing is left to cancel from here: the button only closes, and says so.
  const onlyCloses = done || (phase === 'sign' && signingStage === 'stopped')

  function close(nextOpen: boolean) {
    if (!nextOpen && changed.current) onDone?.()
    onOpenChange(nextOpen)
  }

  const closeButton = (
    <Button variant="ghost" onClick={() => close(false)}>
      {onlyCloses ? tb('close') : tb('cancel')}
    </Button>
  )

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>{phase === 'sign' ? (done ? t('title_done') : t('title_sign')) : t('title')}</DialogTitle>
          <DialogDescription className="sr-only">{t('title')}</DialogDescription>
        </DialogHeader>

        {phase === 'preview' && (
          <div className="space-y-4">
            <BankPaymentAccountGate availability={setup.availability} payableAccounts={setup.payableAccounts} unsupportedBank={setup.unsupportedBank}>
              {setup.verificationLine}
              <div className="text-[13px]">
                <PaymentAccountPicker accounts={setup.payableAccounts} accountId={setup.accountId} onChange={setup.setAccountId} />
              </div>
              {children}
            </BankPaymentAccountGate>
            <DialogFooter>
              {closeButton}
              {action}
            </DialogFooter>
          </div>
        )}

        {phase === 'sign' && signing(closeButton)}
      </DialogContent>
    </Dialog>
  )
}
