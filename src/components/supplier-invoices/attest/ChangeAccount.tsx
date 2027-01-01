'use client'

import { useCompany } from '@/contexts/CompanyContext'
import { useAccounts } from '@/lib/reference-data/hooks'
import { AccountPickPopover } from './AccountPickPopover'

/** The account picker with the active company's own chart. Apart from AttestFacts: the mail's pages have no company to read one for. */
export function ChangeAccount({ anchor, onClose, onPick }: { anchor: HTMLElement; onClose: () => void; onPick: (account: string) => void }) {
  const { company } = useCompany()
  const { accounts } = useAccounts()
  return (
    <AccountPickPopover anchor={anchor} onClose={onClose} entityType={company?.entity_type} accounts={accounts} onPick={onPick} />
  )
}
