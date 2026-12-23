'use client'

import { useTranslations } from 'next-intl'
import { EllipsisHorizontalIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { SettingsGroup, SettingsRow, SettingsRowEnd } from '@/components/settings/SettingsRows'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { OpenPaymentsConnectionRow } from './OpenPaymentsConnectionRows'
import { SignatoryLinkDialog, useSignatoryLinkFlow } from './SignatoryLinkDialog'
import type { BankConnectFlow } from './use-bank-connect-flow'
import type { BankConnectionRow } from './use-open-payments-connections'

interface OpenPaymentsBankSectionProps {
  flow: BankConnectFlow
  connections: BankConnectionRow[]
  onChanged: () => void
  /** Whether the company may start a consent (lib/bank-feed/door.ts): the connect row and Förnya. */
  canConnect: boolean
}

/**
 * Bank (PSD2) settings, the top section when Open Payments is available or
 * the company already holds an Open Payments connection: the connect row and
 * the Open Payments connections, above the Enable Banking panel that still
 * manages the older connections. A company the door no longer admits (a
 * cardless trial) still sees and can remove the connections it has. Beside
 * Koppla bank, an owner or admin can send the connecting to a firmatecknare
 * who holds the bank access and has no login (the signatory link: the route
 * and the table's policy ask for the same roles).
 */
export function OpenPaymentsBankSection({ flow, connections, onChanged, canConnect }: OpenPaymentsBankSectionProps) {
  const t = useTranslations('settings_banking')
  const tConnections = useTranslations('settings_connections')
  const { canWrite } = useCanWrite()
  const active = useCompanyOptional()
  // Never from a sandbox: its books are made up, and the route refuses it.
  const canInvite = !active?.isSandbox && (active?.role === 'owner' || active?.role === 'admin')
  const signatoryLink = useSignatoryLinkFlow()
  return (
    <SettingsGroup label={t('op_group')} help={t('op_connect_help')}>
      {canConnect && (
        <SettingsRow label={t('op_connect_label')} borderless={connections.length === 0}>
          <SettingsRowEnd>
            <Button onClick={() => flow.open('new')} disabled={!canWrite}>
              {t('op_connect_button')}
            </Button>
            {canInvite && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon" aria-label={tConnections('more_actions')}>
                    <EllipsisHorizontalIcon className="h-[15px] w-[15px]" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => signatoryLink.open()}>{tConnections('send_signatory_link')}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </SettingsRowEnd>
        </SettingsRow>
      )}
      {connections.map((connection) => (
        <OpenPaymentsConnectionRow key={connection.id} connection={connection} flow={flow} onChanged={onChanged} canRenew={canConnect} />
      ))}
      <SignatoryLinkDialog flow={signatoryLink} />
    </SettingsGroup>
  )
}
