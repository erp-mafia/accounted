'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { EmptyState } from '@/components/ui/empty-state'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table-classes'
import type { FormerKycClient } from '@/lib/clients/kyc-fields'
import { cn, formatDate } from '@/lib/utils'
import { ClientKycDrawer, KycCell } from '../ClientKyc'

/**
 * Tidigare klienter: one row per company that left the byrå team or was
 * deleted by its owner, with how it ended and the team's kundkännedom record
 * in force. A row opens the records in the client list's drawer, read only:
 * a former client takes no new assessment.
 */
export default function FormerClientsTable({ clients }: { clients: FormerKycClient[] }) {
  const t = useTranslations('clients')
  const [target, setTarget] = useState<FormerKycClient | null>(null)

  if (clients.length === 0) {
    return <EmptyState title={t('former_empty')} />
  }

  return (
    <>
      <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={TH_CLASS}>{t('col_company')}</th>
              <th className={TH_CLASS}>{t('former_col_status')}</th>
              <th className={TH_CLASS}>{t('col_kyc')}</th>
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {clients.map((client) => (
              <tr
                key={client.companyId}
                onClick={() => setTarget(client)}
                className="group cursor-pointer transition-colors duration-150 hover:bg-secondary/35"
              >
                <td className={TD_CLASS}>
                  <span className="flex items-center gap-2 whitespace-nowrap">
                    <span className="font-medium text-foreground">{client.name}</span>
                    {client.orgNumber && <span className="text-xs tabular-nums text-muted-foreground">{client.orgNumber}</span>}
                  </span>
                </td>
                <td className={cn(TD_CLASS, 'whitespace-nowrap text-muted-foreground')}>
                  {client.ended.kind === 'deleted' ? (
                    <span className="date-figures">{t('former_deleted', { date: formatDate(client.ended.on) })}</span>
                  ) : (
                    t('former_left')
                  )}
                </td>
                <td className={TD_CLASS}>
                  <KycCell summary={client.kyc} disabled={false} clientName={client.name} onOpen={() => setTarget(client)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ClientKycDrawer
        target={target ? { companyId: target.companyId, name: target.name } : null}
        onOpenChange={(open) => {
          if (!open) setTarget(null)
        }}
        readOnlyNote={t('former_read_only')}
      />
    </>
  )
}
