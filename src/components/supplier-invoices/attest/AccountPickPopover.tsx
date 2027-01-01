'use client'

import { useState } from 'react'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import { CategoryPopover } from '@/components/transactions/CategoryPopover'
import TemplatePicker from '@/components/transactions/TemplatePicker'
import type { BASAccount, EntityType } from '@/types'

/**
 * Another cost account for a supplier invoice's line, picked beside what was
 * pressed: a template's debit account, or any account in the company's own
 * chart by number or name. The invoice page's account chip and the attest
 * view's Byt open the same one.
 */
export function AccountPickPopover({
  anchor,
  onClose,
  entityType,
  accounts,
  onPick,
}: {
  anchor: HTMLElement
  onClose: () => void
  entityType?: EntityType
  accounts: BASAccount[]
  onPick: (account: string) => void
}) {
  const [manual, setManual] = useState('')
  const pick = (account: string) => {
    onClose()
    if (account) onPick(account)
  }
  return (
    <CategoryPopover anchor={anchor} onClose={onClose}>
      <div className="flex min-h-0 flex-col overflow-hidden">
        <TemplatePicker direction="expense" entityType={entityType} dense onSelect={(template) => pick(template.debit_account)} onSelectAccount={pick} />
      </div>
      {/* The template search covers the common accounts, this covers the rest. */}
      <div className="border-t-hairline bg-background px-3 py-2">
        <AccountCombobox value={manual} accounts={accounts} onChange={setManual} onCommit={pick} />
      </div>
    </CategoryPopover>
  )
}
