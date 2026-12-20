'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { BuildingOfficeIcon, PlusIcon } from '@/components/icons'
import { SplitButton } from '@/components/ui/split-button'
import NewClientCompanyDialog from '@/components/dashboard/NewClientCompanyDialog'
import TakeInCompanyButton from './TakeInCompanyButton'

/**
 * The client list's one primary: "Nytt klientbolag" (WL-15), and behind its
 * caret the other way a client comes in, taking in a company that already is
 * here. Rendered for the byrå's owners and admins only (the page checks; the
 * create RPC and the take-in route enforce it).
 */
export default function AddClientButton() {
  const t = useTranslations('clients')
  const [creating, setCreating] = useState(false)
  return (
    <>
      <TakeInCompanyButton
        trigger={(openTakeIn) => (
          <SplitButton
            options={[
              { key: 'new', label: t('new_client_company'), icon: PlusIcon, onSelect: () => setCreating(true) },
              { key: 'take_in', label: t('take_in_button'), icon: BuildingOfficeIcon, onSelect: openTakeIn },
            ]}
          />
        )}
      />
      <NewClientCompanyDialog open={creating} onOpenChange={setCreating} />
    </>
  )
}
