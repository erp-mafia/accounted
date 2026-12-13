'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useToast } from '@/components/ui/use-toast'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { parseAmountInput } from '@/lib/money'
import { manualCounterAccountProblem } from '@/lib/payments/orders/manual-counter-account'
import { earliestExecutionDateIso } from '@/lib/payments/bank-days'
import { GIRO_MESSAGE_MAX } from '@/lib/payments/supplier-payee'
import { useAccounts } from '@/lib/reference-data/hooks'
import { formatDate } from '@/lib/utils'
import { BankPaymentAccountGate, useBankPaymentDialog } from './bank-payment-dialog'
import { PaymentAccountPicker } from './PaymentAccountPicker'
import { prepareManualPayment, type ManualPaymentInput } from './payments-client'

type PayeeKind = ManualPaymentInput['payee']['type']

const FIELD_ROW = 'flex items-center justify-between gap-4'
const FIELD_INPUT = 'h-8 w-[220px] max-w-full'

/**
 * Ny betalning under Betalningar: a payment a person enters by hand, with no
 * supplier invoice behind it (a shareholder loan paid back, a dividend paid
 * out, an expense claim already booked as a debt). The person names the
 * payee (a bank account, a bankgiro or a plusgiro), the amount, the message,
 * the day, the account it leaves from and the balance-sheet account it is
 * booked against. Creating it makes a draft and nothing more: it waits under
 * Att godkänna, where a new account is confirmed and the payment approved
 * and signed with BankID like every other. When the bank's debit arrives it
 * is booked against the chosen account.
 */
export default function NewManualPaymentDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => void
}) {
  const t = useTranslations('manual_payment')
  const { toast } = useToast()
  const [kind, setKind] = useState<PayeeKind>('bank_account')
  const setup = useBankPaymentDialog(open, { toGiro: kind !== 'bank_account' })
  const { availability, payableAccounts, unsupportedBank, accountId, setAccountId, rememberAccount, fail } = setup
  const { accounts } = useAccounts(true)

  // One key per opened form: a second send of the same form returns the same draft.
  const [idempotencyKey] = useState(() => crypto.randomUUID())
  const [name, setName] = useState('')
  const [clearing, setClearing] = useState('')
  const [account, setAccount] = useState('')
  const [giro, setGiro] = useState('')
  const [amountText, setAmountText] = useState('')
  const [message, setMessage] = useState('')
  const [executionDate, setExecutionDate] = useState('')
  const [counterAccount, setCounterAccount] = useState('')
  const [busy, setBusy] = useState(false)

  const today = todayIsoStockholm()
  const earliest = earliestExecutionDateIso(today)
  const amount = parseAmountInput(amountText)
  const amountInvalid = amountText.trim() !== '' && !(amount !== null && amount > 0)

  // What the payment may be booked against: the one rule the server holds too.
  const bankLedgers = useMemo(() => new Set((availability?.accounts ?? []).map((a) => a.ledger_account)), [availability])
  const counterAccounts = useMemo(() => accounts.filter((a) => manualCounterAccountProblem(a, bankLedgers) === null), [accounts, bankLedgers])
  const counterKnown = counterAccounts.some((a) => a.account_number === counterAccount)

  const payeeFilled = kind === 'bank_account' ? clearing.trim() !== '' && account.trim() !== '' : giro.trim() !== ''
  const ready = Boolean(accountId) && name.trim() !== '' && payeeFilled && amount !== null && amount > 0 && message.trim() !== '' && counterKnown

  async function create() {
    if (!ready || amount === null) return
    setBusy(true)
    try {
      const prepared = await prepareManualPayment({
        cashAccountId: accountId,
        amount,
        executionDate: executionDate || null,
        payee:
          kind === 'bank_account'
            ? { type: kind, clearing: clearing.trim(), account: account.trim(), name: name.trim() }
            : { type: kind, number: giro.trim(), name: name.trim() },
        message: message.trim(),
        counterAccount,
        idempotencyKey,
      })
      rememberAccount()
      const moved = prepared.warnings.find((w) => w.code === 'date_moved')
      toast({
        title: t('created_title'),
        description: moved ? `${t('created_description')} ${t('date_moved', { date: formatDate(moved.to) })}` : t('created_description'),
      })
      onCreated()
      onOpenChange(false)
    } catch (error) {
      fail(t('create_failed_title'), error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <BankPaymentAccountGate availability={availability} payableAccounts={payableAccounts} unsupportedBank={unsupportedBank}>
          <div className="space-y-4 text-[13px]">
            <PaymentAccountPicker accounts={payableAccounts} accountId={accountId} onChange={setAccountId} />
            <dl className="space-y-2">
              <div className={FIELD_ROW}>
                <dt>
                  <label htmlFor="manual-payment-name" className="text-muted-foreground">
                    {t('payee_name_label')}
                  </label>
                </dt>
                <dd>
                  <Input id="manual-payment-name" value={name} maxLength={70} onChange={(e) => setName(e.target.value)} className={FIELD_INPUT} />
                </dd>
              </div>
              <div className={FIELD_ROW}>
                <dt>
                  <label htmlFor="manual-payment-kind" className="text-muted-foreground">
                    {t('payee_kind_label')}
                  </label>
                </dt>
                <dd>
                  <select
                    id="manual-payment-kind"
                    className="h-8 w-[220px] max-w-full rounded-lg bg-control px-2 text-[13px] shadow-raised"
                    value={kind}
                    onChange={(e) => setKind(e.target.value as PayeeKind)}
                  >
                    <option value="bank_account">{t('kind_bank_account')}</option>
                    <option value="bankgiro">{t('kind_bankgiro')}</option>
                    <option value="plusgiro">{t('kind_plusgiro')}</option>
                  </select>
                </dd>
              </div>
              {kind === 'bank_account' ? (
                <>
                  <div className={FIELD_ROW}>
                    <dt>
                      <label htmlFor="manual-payment-clearing" className="text-muted-foreground">
                        {t('clearing_label')}
                      </label>
                    </dt>
                    <dd>
                      <Input
                        id="manual-payment-clearing"
                        inputMode="numeric"
                        value={clearing}
                        onChange={(e) => setClearing(e.target.value)}
                        className={`${FIELD_INPUT} tabular-nums`}
                      />
                    </dd>
                  </div>
                  <div className={FIELD_ROW}>
                    <dt>
                      <label htmlFor="manual-payment-account" className="text-muted-foreground">
                        {t('account_label')}
                      </label>
                    </dt>
                    <dd>
                      <Input
                        id="manual-payment-account"
                        inputMode="numeric"
                        value={account}
                        onChange={(e) => setAccount(e.target.value)}
                        className={`${FIELD_INPUT} tabular-nums`}
                      />
                    </dd>
                  </div>
                </>
              ) : (
                <div className={FIELD_ROW}>
                  <dt>
                    <label htmlFor="manual-payment-giro" className="text-muted-foreground">
                      {t(kind === 'bankgiro' ? 'bankgiro_label' : 'plusgiro_label')}
                    </label>
                  </dt>
                  <dd>
                    <Input
                      id="manual-payment-giro"
                      inputMode="numeric"
                      value={giro}
                      onChange={(e) => setGiro(e.target.value)}
                      className={`${FIELD_INPUT} tabular-nums`}
                    />
                  </dd>
                </div>
              )}
              <div className={FIELD_ROW}>
                <dt>
                  <label htmlFor="manual-payment-amount" className="text-muted-foreground">
                    {t('amount_label')}
                  </label>
                </dt>
                <dd>
                  <Input
                    id="manual-payment-amount"
                    inputMode="decimal"
                    value={amountText}
                    onChange={(e) => setAmountText(e.target.value)}
                    aria-invalid={amountInvalid || undefined}
                    className={`${FIELD_INPUT} text-right tabular-nums`}
                  />
                </dd>
              </div>
              <div className={FIELD_ROW}>
                <dt>
                  <label htmlFor="manual-payment-message" className="text-muted-foreground">
                    {t('message_label')}
                  </label>
                </dt>
                <dd>
                  <Input
                    id="manual-payment-message"
                    value={message}
                    maxLength={GIRO_MESSAGE_MAX}
                    onChange={(e) => setMessage(e.target.value)}
                    className={FIELD_INPUT}
                  />
                </dd>
              </div>
              <div className={FIELD_ROW}>
                <dt>
                  <label htmlFor="manual-payment-date" className="text-muted-foreground">
                    {t('date_label')}
                  </label>
                </dt>
                <dd>
                  <Input
                    id="manual-payment-date"
                    type="date"
                    min={earliest}
                    value={executionDate || earliest}
                    onChange={(e) => setExecutionDate(e.target.value)}
                    className={`${FIELD_INPUT} tabular-nums`}
                  />
                </dd>
              </div>
              <div className={FIELD_ROW}>
                <dt>
                  <label htmlFor="manual-payment-counter-account" className="text-muted-foreground">
                    {t('counter_account_label')}
                  </label>
                </dt>
                <dd className="w-[220px] max-w-full">
                  <AccountCombobox
                    id="manual-payment-counter-account"
                    value={counterAccount}
                    accounts={counterAccounts}
                    onChange={setCounterAccount}
                    placeholder={t('counter_account_placeholder')}
                    className="h-8"
                  />
                </dd>
              </div>
            </dl>
            {amountInvalid && <p className="text-xs text-destructive">{t('amount_invalid')}</p>}
            <p className="text-xs text-muted-foreground">{t('counter_account_hint')}</p>
            <p className="text-xs text-muted-foreground">{t('next_step')}</p>
          </div>
        </BankPaymentAccountGate>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            {t('cancel')}
          </Button>
          <Button onClick={() => void create()} disabled={!ready || busy}>
            {t('create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
