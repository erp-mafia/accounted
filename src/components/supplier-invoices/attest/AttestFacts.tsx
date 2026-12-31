'use client'

import { useState, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import { useLocale, useTranslations } from 'next-intl'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { shortDate } from '@/lib/inkorg/dates'
import type { AttestFactsView } from '@/lib/supplier-invoices/decision-facts'
import { cn, formatCurrency } from '@/lib/utils'
import { useAccountWhy } from './use-account-why'

const ChangeAccount = dynamic(() => import('./ChangeAccount').then((mod) => mod.ChangeAccount))

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b-hairline py-2.5">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd data-ph-mask="" className="min-w-0 text-right [overflow-wrap:anywhere]">
        {children}
      </dd>
    </div>
  )
}

/**
 * What a yes to a supplier invoice rests on, the same rows wherever it is
 * given (the Inkorg, the invoice list, Hem, the invoice's page and the mail's
 * pages): the account it lands on and why, the verifikat when it is booked
 * (the day it books on when this yes books it), when it is due, and a payment
 * that seems made already. A row is there only when it says something.
 */
export function AttestFacts({
  facts,
  due,
  booksOn = null,
  rejected = null,
  registeredBy = null,
  onMoveAccount,
  className,
}: {
  /** Null where they could not be read: only what the invoice itself says is shown. */
  facts: AttestFactsView | null
  due: string
  /** The day this yes books the invoice on; null when it books nothing. */
  booksOn?: string | null
  /** Who said no and why: in amber while it `stands`, else what has been corrected since. */
  rejected?: { said: string; stands: boolean } | null
  /** Who registered the invoice, on the mail's pages: there is no invoice page to look it up on. */
  registeredBy?: string | null
  /** Byt on an account; left out where it cannot be changed. */
  onMoveAccount?: (from: string, to: string) => Promise<void>
  className?: string
}) {
  const t = useTranslations('attest_view')
  const locale = useLocale()
  const [changing, setChanging] = useState<{ anchor: HTMLElement; from: string } | null>(null)
  const { accounts = [], reason = null, booked = null, looks_paid: paid = null } = facts ?? {}
  const why = useAccountWhy()(reason)

  return (
    <>
      <dl className={cn('border-t-hairline text-[13px]', className)}>
        {rejected && (
          <Row label={t(rejected.stands ? 'rejected' : 'corrected')}>
            <span className={rejected.stands ? 'text-attn' : undefined}>{rejected.said}</span>
          </Row>
        )}
        {facts && (
          <Row label={t('account')}>
            {accounts.length === 0 && <span className="text-attn">{t('account_none')}</span>}
            {accounts.map((entry, index) => (
              <span key={entry.account} className={cn('block', index > 0 && 'mt-1.5')}>
                <span translate="no" className="tabular-nums">
                  {entry.account}
                </span>{' '}
                {entry.name}
                {accounts.length > 1 && <span className="tabular-nums text-muted-foreground"> {formatCurrency(entry.amount, facts.accounts_currency)}</span>}
                {(onMoveAccount || (index === 0 && why)) && (
                  <span className="block text-xs text-muted-foreground">
                    {index === 0 && why && <span className={reason?.kind === 'differs' ? 'text-attn' : undefined}>{why}</span>}
                    {index === 0 && why && onMoveAccount && ' · '}
                    {onMoveAccount && (
                      <button
                        type="button"
                        className={QUIET_LINK_CLASS}
                        aria-label={t('change_account_of', { account: entry.account })}
                        onClick={(event) => setChanging({ anchor: event.currentTarget, from: entry.account })}
                      >
                        {t('change_account')}
                      </button>
                    )}
                  </span>
                )}
              </span>
            ))}
          </Row>
        )}
        {booked ? (
          <Row label={t('booked')}>
            {booked.voucher}, {shortDate(booked.entry_date, locale)}
          </Row>
        ) : (
          booksOn && <Row label={t('books_on')}>{shortDate(booksOn, locale)}</Row>
        )}
        <Row label={t('due')}>{shortDate(due, locale)}</Row>
        {registeredBy && <Row label={t('registered_by')}>{registeredBy}</Row>}
        {paid && (
          <Row label={t('payment')}>
            <span className="text-attn">
              {paid.kind === 'verifikat' ? t('paid_by_voucher', { voucher: paid.voucher }) : t('paid_by_bank', { date: shortDate(paid.date, locale) })}
            </span>
          </Row>
        )}
      </dl>
      {changing && onMoveAccount && (
        <ChangeAccount anchor={changing.anchor} onClose={() => setChanging(null)} onPick={(to) => to !== changing.from && void onMoveAccount(changing.from, to)} />
      )}
    </>
  )
}
