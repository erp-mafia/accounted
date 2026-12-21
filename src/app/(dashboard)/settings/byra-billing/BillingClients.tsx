'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table-classes'
import type { ClientsAccessView } from '@/lib/byra-billing/view'
import { cn, formatDate } from '@/lib/utils'
import { AccessCell, AccessDialog } from '@/app/(dashboard)/clients/ClientAccess'
import { StopPayingButton } from './ByraBillingActions'

export interface BillingClientRow {
  companyId: string
  name: string
  /** The byrå's subscription charges for the company. */
  paid: boolean
  /** When the byrå chose to pay for it; null when it made no choice. */
  since: string | null
  /** The byrå pays for it, and the company has started to pay itself too. */
  alsoPaysItself: boolean
}

/**
 * The byrå's clients on Betalning. Where the byrå chooses who pays (access),
 * every client is a row with its state and the choice (Aktivera, Påminn);
 * otherwise (an agreement, or byrå billing off with a subscription still
 * open) only the companies the byrå pays for. A company the byrå pays for
 * can be switched off; without the access column it also says since when.
 */
export function BillingClients({ rows, access }: { rows: BillingClientRow[]; access: ClientsAccessView | null }) {
  const t = useTranslations('clients')
  const [target, setTarget] = useState<BillingClientRow | null>(null)
  const chosen = target ? access?.companies[target.companyId] : undefined
  // Where the access column shows, its state says since when the byrå pays.
  const showSince = !access && rows.some((row) => row.paid)
  return (
    <>
      <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={TH_CLASS}>{t('billing_col_company')}</th>
              {access && <th className={TH_CLASS}>{t('col_access')}</th>}
              {showSince && <th className={TH_CLASS}>{t('billing_col_since')}</th>}
              <th className={TH_CLASS}>
                <span className="sr-only">{t('col_actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const state = access?.companies[row.companyId]
              return (
                <tr key={row.companyId}>
                  <td className={TD_CLASS}>
                    <span className="font-medium text-foreground">{row.name}</span>
                    {row.alsoPaysItself && <span className="ml-2 text-attn">{t('billing_also_pays_itself')}</span>}
                  </td>
                  {access && (
                    <td className={TD_CLASS}>
                      {state ? (
                        // As narrow as in the client list, so the action stands by the state.
                        <div className="max-w-72">
                          <AccessCell
                            state={state.state}
                            canManage={access.canManage}
                            disabled={false}
                            clientName={row.name}
                            onChoose={() => setTarget(row)}
                          />
                        </div>
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                    </td>
                  )}
                  {showSince && (
                    <td className={cn(TD_CLASS, 'date-figures text-muted-foreground')}>{row.paid && row.since ? formatDate(row.since) : null}</td>
                  )}
                  <td className={cn(TD_CLASS, 'text-right')}>
                    {row.paid && <StopPayingButton companyId={row.companyId} clientName={row.name} />}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {access && (
        <AccessDialog
          access={access}
          target={
            target && chosen
              ? { companyId: target.companyId, name: target.name, state: chosen.state, clientContacts: chosen.clientContacts }
              : null
          }
          onOpenChange={(open) => {
            if (!open) setTarget(null)
          }}
        />
      )}
    </>
  )
}
