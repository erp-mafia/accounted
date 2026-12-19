'use client'

import { Fragment, useMemo, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { BuildingLibraryIcon, CreditCardIcon, PlusIcon, WalletIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { useFeedConnector } from '@/lib/hooks/use-feed-connector'
import AddCardAccountDialog from './AddCardAccountDialog'
import AddCurrencyAccountDialog from './AddCurrencyAccountDialog'
import AddFetchBankAccountDialog from './AddFetchBankAccountDialog'
import { BankFetchSyncDialog } from '@/components/banking/BankFetchSync'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { cashAccountFetchBank, type FetchAccountRef } from '@/lib/cash-accounts/labels'
import { FETCH_BANKS, FETCH_BANK_IDS, isFetchBank, type FetchBank } from '@/lib/cash-accounts/fetch-banks'
import { useFetchBanksEnabled } from '@/lib/hooks/use-fetch-banks-enabled'

/**
 * The one way in for anything that brings transactions (UI v2 PR 8): a
 * dialog with every source on view, each with its mark and one line on what
 * it brings. A bank through PSD2, the skattekonto through Skatteverket, and
 * the payment and shop services through their imports. Each row lands on
 * the page that connects that source; nothing is set up from here. The
 * payment and shop rows are listed only when their extension is enabled, as
 * in Kopplingar and on the import page. A company card is set up right here
 * (AddCardAccountDialog): it has no connection page of its own. So is a
 * payment service or currency account such as PayPal (AddCurrencyAccountDialog):
 * an account in one currency with no bank details, filled from its file.
 * Avanza and Northmill are added and fetched with BankID when the
 * bank-browser worker runs; an account that already exists offers its fetch.
 */
const SOURCES: ReadonlyArray<{ key: string; href: string; logo: string | null; extension?: string }> = [
  { key: 'bank', href: '/settings/banking', logo: null },
  { key: 'skattekonto', href: '/settings/skatteverket', logo: '/logos/skatteverket_color.svg' },
  { key: 'stripe', href: '/import?mode=stripe', logo: '/logos/banks/stripe.png', extension: 'stripe' },
  { key: 'shopify', href: '/import?mode=shopify', logo: '/logos/shopify.svg', extension: 'shopify' },
  { key: 'woocommerce', href: '/import?mode=woocommerce', logo: '/logos/woocommerce.svg', extension: 'woocommerce' },
  { key: 'nyehandel', href: '/import?mode=nyehandel', logo: '/logos/nyehandel.png', extension: 'nyehandel' },
  { key: 'zettle', href: '/import?mode=zettle', logo: '/logos/zettle.svg', extension: 'zettle' },
]

// The enabled set is fixed at build time, so filtering once is enough.
const LISTED_SOURCES = SOURCES.filter((s) => !s.extension || ENABLED_EXTENSION_IDS.has(s.extension))

const ROW_CLASS =
  'flex w-full items-center gap-3 px-5 py-3 text-left transition-colors duration-150 hover:bg-secondary/60 focus-visible:bg-secondary/60 focus-visible:outline-none'

function RowText({ title, description }: { title: string; description: string }) {
  return (
    <span className="min-w-0">
      <span className="block text-[13px] font-medium">{title}</span>
      <span className="block text-xs text-muted-foreground">{description}</span>
    </span>
  )
}

function IconTile({ children }: { children: React.ReactNode }) {
  return (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm bg-secondary text-muted-foreground">
      {children}
    </span>
  )
}

export default function AddAccountMenu() {
  const t = useTranslations('accounts_v2')
  const [open, setOpen] = useState(false)
  const [cardOpen, setCardOpen] = useState(false)
  const [currencyOpen, setCurrencyOpen] = useState(false)
  const [fetchBank, setFetchBank] = useState<FetchBank | null>(null)
  const [syncing, setSyncing] = useState<FetchAccountRef | null>(null)
  // Every choice in the dialog connects or creates an account.
  const { canWrite, lockedTitle } = useViewerLock()
  // Listed where the installation can connect a store, as in Kopplingar; asked when the dialog opens.
  const nyehandel = useFeedConnector('nyehandel', open)
  const sources = LISTED_SOURCES.filter((s) => s.key !== 'nyehandel' || nyehandel.configured)
  const fetchEnabled = useFetchBanksEnabled(canWrite)
  // ?add=<bank> (the dashboard's "Anslut" chip): straight into adding that bank's account.
  const searchParams = useSearchParams()
  const addParam = searchParams.get('add')
  const [addDismissed, setAddDismissed] = useState(false)
  const addingBank = fetchBank ?? (!addDismissed && canWrite && isFetchBank(addParam) ? addParam : null)
  const { cashAccounts } = useCashAccounts({ enabledOnly: true })
  // Each existing Avanza/Northmill account gets its own fetch; a new one can always be added.
  const fetchable = useMemo(
    () => cashAccounts.flatMap((a) => {
      const bank = cashAccountFetchBank(a)
      return bank ? [{ id: a.id, bank, name: a.name || a.ledger_account }] : []
    }),
    [cashAccounts],
  )
  return (
    <>
      <Button onClick={() => setOpen(true)} disabled={!canWrite} title={lockedTitle}>
        <PlusIcon className="h-4 w-4" />
        {t('add_account')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="confirm" className="p-0">
          <DialogHeader className="px-5 pt-5">
            <DialogTitle>{t('add_account')}</DialogTitle>
          </DialogHeader>
          <ul className="border-t-hairline pb-2">
            {sources.map((s) => (
              <Fragment key={s.key}>
                <li>
                  <Link href={s.href} onClick={() => setOpen(false)} className={ROW_CLASS}>
                    {s.logo ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={s.logo} alt="" className="h-8 w-8 shrink-0 rounded-sm object-contain" />
                    ) : (
                      <IconTile>
                        <BuildingLibraryIcon className="h-4 w-4" />
                      </IconTile>
                    )}
                    <RowText title={t(`add_${s.key}`)} description={t(`add_${s.key}_desc`)} />
                  </Link>
                </li>
                {/* Right after the bank: a card is the other account a company pays from. */}
                {s.key === 'bank' && (
                  <li>
                    <button
                      type="button"
                      className={ROW_CLASS}
                      onClick={() => { setOpen(false); setCardOpen(true) }}
                    >
                      <IconTile><CreditCardIcon className="h-4 w-4" /></IconTile>
                      <RowText title={t('add_card')} description={t('add_card_desc')} />
                    </button>
                  </li>
                )}
                {s.key === 'bank' && (
                  <li>
                    <button
                      type="button"
                      className={ROW_CLASS}
                      onClick={() => { setOpen(false); setCurrencyOpen(true) }}
                    >
                      <IconTile><WalletIcon className="h-4 w-4" /></IconTile>
                      <RowText title={t('add_currency_account')} description={t('add_currency_account_desc')} />
                    </button>
                  </li>
                )}
                {/* BankID banks: a new account, or a fetch onto one that exists. */}
                {s.key === 'bank' && fetchEnabled && FETCH_BANK_IDS.map((id) => (
                  <li key={`fetch-${id}`}>
                    <button type="button" className={ROW_CLASS} onClick={() => { setOpen(false); setFetchBank(id) }}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={FETCH_BANKS[id].logo} alt="" className="h-8 w-8 shrink-0 rounded-sm object-contain" />
                      <RowText title={t('add_fetch', { bank: FETCH_BANKS[id].name })} description={t('add_fetch_desc')} />
                    </button>
                  </li>
                ))}
                {s.key === 'bank' && fetchEnabled && fetchable.map((account) => (
                  <li key={`sync-${account.id}`}>
                    <button type="button" className={ROW_CLASS} onClick={() => { setOpen(false); setSyncing(account) }}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={FETCH_BANKS[account.bank].logo} alt="" className="h-8 w-8 shrink-0 rounded-sm object-contain" />
                      <RowText title={t('sync_account', { account: account.name })} description={t('add_fetch_existing_desc')} />
                    </button>
                  </li>
                ))}
              </Fragment>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
      <AddCardAccountDialog open={cardOpen} onOpenChange={setCardOpen} />
      <AddCurrencyAccountDialog open={currencyOpen} onOpenChange={setCurrencyOpen} />
      <AddFetchBankAccountDialog bank={addingBank} onOpenChange={(open) => { if (!open) { setFetchBank(null); setAddDismissed(true) } }} />
      <BankFetchSyncDialog account={syncing} onClose={() => setSyncing(null)} />
    </>
  )
}
