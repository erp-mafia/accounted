'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Input } from '@/components/ui/input'
import { DraftPaymentDialogFrame, useBankPaymentDialog, useDraftPaymentCreate } from '@/components/payments/bank-payment-dialog'
import { PaymentAccountPicker } from '@/components/payments/PaymentAccountPicker'
import { prepareExpensePayoutPayment } from '@/components/payments/payments-client'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { earliestExecutionDateIso, latestExecutionDateIso } from '@/lib/payments/bank-days'
import { EXPENSE_PAYOUT_MAX_CLAIMS } from '@/lib/salary/expense-claim-bank-payment'
import { GIRO_MESSAGE_MAX } from '@/lib/payments/supplier-payee'
import { formatCurrency } from '@/lib/utils'

const FIELD_ROW = 'flex items-center justify-between gap-4'
const FIELD_INPUT = 'h-8 w-[220px] max-w-full'

/**
 * Betala via banken on the Utlägg page: the picked claims of one employee as
 * one bank payment of their total, to the account on the employee card
 * (lib/expenses/bank-payment.ts). The person picks the account it leaves
 * from, the day and the message. Creating it makes a draft and nothing more:
 * it waits under Betalningar, where it is approved and signed with BankID
 * like every other payment. When the bank's debit arrives the claims are
 * booked as paid against it.
 */
export default function PayExpensesViaBankDialog({
  open,
  onOpenChange,
  onCreated,
  claimIds,
  claimantName,
  total,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => void
  claimIds: string[]
  claimantName: string
  total: number
}) {
  const t = useTranslations('expense_bank_payment')
  const tBank = useTranslations('bank_payments')
  const setup = useBankPaymentDialog(open)
  const { payableAccounts, accountId, setAccountId, account } = setup
  const { busy, create: createDraft, failure: createFailure } = useDraftPaymentCreate('expense_bank_payment', setup, { open, onCreated, onOpenChange })

  // One key per opened form: a second send of the same form returns the same draft.
  const [idempotencyKey] = useState(() => crypto.randomUUID())
  const [typedMessage, setMessage] = useState('')
  const messageMax = account?.account_message_max ?? GIRO_MESSAGE_MAX
  // What is shown is what is sent, also after a switch to an account whose bank takes less.
  const message = typedMessage.slice(0, messageMax)
  const [executionDate, setExecutionDate] = useState('')

  const earliest = earliestExecutionDateIso(todayIsoStockholm())
  // One payment pays at most EXPENSE_PAYOUT_MAX_CLAIMS claims: said here, never dropped.
  const tooMany = claimIds.length > EXPENSE_PAYOUT_MAX_CLAIMS
  const ready = Boolean(accountId) && claimIds.length > 0 && !tooMany

  async function create() {
    if (!ready) return
    await createDraft(() =>
      prepareExpensePayoutPayment({
        claimIds,
        cashAccountId: accountId,
        executionDate: executionDate || null,
        message: message.trim() || null,
        idempotencyKey,
      }),
    )
  }

  return (
    <DraftPaymentDialogFrame
      messages="expense_bank_payment"
      open={open}
      onOpenChange={onOpenChange}
      setup={setup}
      busy={busy}
      failure={createFailure}
      ready={ready}
      onCreate={() => void create()}
    >
      {tooMany && <AttnLine>{t('too_many_claims', { max: EXPENSE_PAYOUT_MAX_CLAIMS })}</AttnLine>}
      <PaymentAccountPicker accounts={payableAccounts} accountId={accountId} onChange={setAccountId} />
      <dl className="space-y-2">
        <div className={FIELD_ROW}>
          <dt className="text-muted-foreground">{t('payee_label')}</dt>
          <dd className="text-right">{claimantName}</dd>
        </div>
        <div className={FIELD_ROW}>
          <dt className="text-muted-foreground">{t('amount_label')}</dt>
          <dd className="tabular-nums">{t('amount_value', { count: claimIds.length, total: formatCurrency(total) })}</dd>
        </div>
        <div className={FIELD_ROW}>
          <dt>
            <label htmlFor="expense-bank-payment-message" className="text-muted-foreground">
              {t('message_label')}
            </label>
          </dt>
          <dd>
            <Input
              id="expense-bank-payment-message"
              value={message}
              placeholder={t('message_placeholder')}
              maxLength={messageMax}
              onChange={(e) => setMessage(e.target.value)}
              className={FIELD_INPUT}
            />
          </dd>
        </div>
        <div className={FIELD_ROW}>
          <dt>
            <label htmlFor="expense-bank-payment-date" className="text-muted-foreground">
              {t('date_label')}
            </label>
          </dt>
          <dd>
            <Input
              id="expense-bank-payment-date"
              type="date"
              min={earliest}
              max={latestExecutionDateIso(todayIsoStockholm())}
              value={executionDate || earliest}
              onChange={(e) => setExecutionDate(e.target.value)}
              className={`${FIELD_INPUT} tabular-nums`}
            />
          </dd>
        </div>
      </dl>
      {messageMax < GIRO_MESSAGE_MAX && typedMessage.length >= messageMax && (
        <p className="text-xs text-muted-foreground">{tBank('message_max_hint', { max: messageMax })}</p>
      )}
      <p className="text-xs text-muted-foreground">{t('account_hint')}</p>
      <p className="text-xs text-muted-foreground">
        {t('next_step')}{' '}
        <Link href="/payments" className="underline underline-offset-[3px]">
          {t('next_step_link')}
        </Link>
      </p>
    </DraftPaymentDialogFrame>
  )
}
