'use client'

import { useTranslations } from 'next-intl'
import type { CashAccountLedgerMove } from '@/lib/cash-accounts/ledger-change-client'
import { isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'

interface LedgerChangeFactsProps {
  /** The account the person is changing; null when the preview names no move for it. */
  move: CashAccountLedgerMove | null
  toLedger: string
  /** Accounts that trade places with it. */
  swaps?: readonly CashAccountLedgerMove[]
}

/**
 * What a ledger-account change does to the bank rows, from the server's dry
 * run: the unbooked ones follow, the booked ones stay (a verifikat is never
 * rewritten, BFL 5 kap 5 §), and rows the books already hold on the new
 * account are linked afterwards. Shared by every dialog that makes the change.
 * A move onto a company card's liability account, or off it, also says that
 * the account books as a company card from now on, or as a bank account again.
 */
export function LedgerChangeFacts({ move, toLedger, swaps = [] }: LedgerChangeFactsProps) {
  const t = useTranslations('bank_ledger_change')
  const swapLabel = (swap: CashAccountLedgerMove) =>
    [swap.name ?? t('account_generic'), swap.iban_last4 ? `••${swap.iban_last4}` : null].filter(Boolean).join(' ')
  const fromCard = isCardLedgerAccount(move?.from_ledger)
  const toCard = isCardLedgerAccount(toLedger)
  return (
    <ul data-ph-mask="" className="space-y-2 text-[13px] leading-relaxed text-muted-foreground">
      {toCard && !fromCard && <li>{t('becomes_card', { to: toLedger })}</li>}
      {fromCard && !toCard && <li>{t('becomes_bank', { to: toLedger })}</li>}
      {move && move.unbooked_rows > 0 && <li>{t('unbooked', { count: move.unbooked_rows, to: toLedger })}</li>}
      <li>
        {move && move.booked_rows > 0 && move.from_ledger
          ? t('booked', { count: move.booked_rows, from: move.from_ledger })
          : t('nothing_booked')}
      </li>
      {swaps.map((swap) => (
        <li key={swap.cash_account_id ?? swap.to_ledger}>
          {t('swap', { account: swapLabel(swap), from: swap.from_ledger ?? '-', to: swap.to_ledger })}
        </li>
      ))}
      <li>{t('matching', { to: toLedger })}</li>
    </ul>
  )
}
