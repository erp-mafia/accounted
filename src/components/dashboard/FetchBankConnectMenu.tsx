'use client'

import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { BuildingLibraryIcon } from '@/components/icons'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { FETCH_BANKS, FETCH_BANK_IDS } from '@/lib/cash-accounts/fetch-banks'

export default function FetchBankConnectMenu({ className, connectBankHref }: {
  className: string
  connectBankHref: string
}) {
  const router = useRouter()
  const t = useTranslations('dashboard')
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={className} aria-label={t('kopplingar_bank_aria')}>
          {t('kopplingar_connect')}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {FETCH_BANK_IDS.map((id) => {
          const bank = FETCH_BANKS[id]
          const logo = bank.logo
          return (
            // Konton's add dialog for the bank: BankID, pick or type the account, first sync.
            <DropdownMenuItem key={bank.id} onSelect={() => router.push(`/accounts?add=${bank.id}`)}>
              {logo
                // eslint-disable-next-line @next/next/no-img-element
                ? <img src={logo} alt="" className="mr-2 h-4 w-4 rounded-sm" />
                : <BuildingLibraryIcon className="mr-2 h-4 w-4 text-muted-foreground" aria-hidden />}
              {bank.name}
            </DropdownMenuItem>
          )
        })}
        <DropdownMenuItem onSelect={() => router.push(connectBankHref)}>
          <BuildingLibraryIcon className="mr-2 h-4 w-4 text-muted-foreground" aria-hidden />
          {t('kopplingar_bank_other')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
