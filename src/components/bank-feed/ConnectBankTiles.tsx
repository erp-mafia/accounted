'use client'

import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { BankTiles } from './BankTiles'
import { chosenBankOptions, useBankConnectFlow } from './use-bank-connect-flow'
import { useOpenPaymentsAvailability } from './use-open-payments-availability'

/** The bank dialog, loaded when it is first opened. */
const BankConnectDialog = dynamic(() => import('./BankConnectDialog').then((mod) => mod.BankConnectDialog), { ssr: false })

/**
 * "Koppla banken" on Hem as the banks companies here connect most, one tile
 * each (POPULAR_BANKS), and "Annan bank" for the rest. Where the company's
 * bank is connected through the BankID dialog, a tile opens that dialog right
 * here with its bank already chosen, at its BankID when nothing else is left
 * to choose (chosenBankOptions; Annan bank opens it at the list), and once it
 * closes the page reads the company again (the connected bank's figure, the
 * next first thing, or where the connection stopped). Elsewhere, and until
 * that is known, each tile is the link to where a bank is connected. A bank
 * that signs on its own page comes back to the bank settings, which take the
 * dialog up again.
 */
export function ConnectBankTiles({ href, className }: { href: string; className?: string }) {
  const t = useTranslations('dashboard')
  const router = useRouter()
  const openPayments = useOpenPaymentsAvailability()
  const bankFlow = useBankConnectFlow('banking')
  const inPlace = openPayments.status === 'available'

  return (
    <>
      <BankTiles
        label={t('first_thing_connect_action')}
        bankLabel={(bank) => t('first_thing_connect_bank', { bank: bank.name })}
        otherLabel={t('first_thing_connect_other')}
        onPick={inPlace ? (bank) => (bank ? bankFlow.open('new', chosenBankOptions(bank, openPayments.banks)) : bankFlow.open('new')) : undefined}
        href={href}
        className={className}
      />
      {bankFlow.isOpen ? (
        // The dialog shows its own last step first: the page is read again when it has closed.
        <BankConnectDialog flow={bankFlow} onClosed={() => router.refresh()} />
      ) : null}
    </>
  )
}
