'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { offersStatementFile, type UnfinishedBankState } from '@/lib/bank-sync/company-bank-state'
import { useBankFeedFailureText } from './use-bank-feed-failure-text'

const LINK = 'underline decoration-foreground/25 underline-offset-[3px] transition-colors hover:text-foreground'

/**
 * What a bank connection that is not finished is waiting for, in a sentence:
 * the account choice in the words the transactions page uses, a refusal with
 * the bank's own reason. Where another try may not help (the bank said no, or
 * the person stopped) a statement file is offered beside it. Inside the books
 * act `onImportFile` leaves the act first: its gate sends a plain link back.
 */
export function BankStateLine({ state, onImportFile }: { state: UnfinishedBankState; onImportFile?: () => void }) {
  const t = useTranslations('bank_state')
  const tBank = useTranslations('bank_connect')
  const tSync = useTranslations('transactions')
  const failure = useBankFeedFailureText({ code: state.kind === 'refused' ? state.failureCode : null }, '')
  const bank = state.bankName ?? t('bank_fallback')
  const fileLink = (chunks: ReactNode) =>
    onImportFile ? (
      <button type="button" onClick={onImportFile} className={LINK}>{chunks}</button>
    ) : (
      <Link href="/import?mode=bank" className={LINK}>{chunks}</Link>
    )
  return (
    <>
      {state.kind === 'choose_accounts' ? tSync('bank_sync_selection_one') : t(`line_${state.kind}`, { bank })}
      {state.kind === 'refused' && failure ? ` ${failure}` : null}
      {offersStatementFile(state) ? <> {tBank.rich('failed_import_file', { link: fileLink })}</> : null}
    </>
  )
}
