'use client'

import { useId, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { formatAccountWithName } from '@/lib/bookkeeping/client-account-names'
import { shortDate } from '@/lib/inkorg/dates'
import { whatWeKnow, type ItemShows, type KnownRow } from '@/lib/inkorg/what-we-know'
import type { AffarContext } from '@/lib/operations/affar-context'
import { formatCurrency } from '@/lib/utils'
import { useDoorName, type MailProvider } from './door-icon'

/**
 * "Det här vet vi": what the affär's context bundle adds to the opened item
 * (lib/inkorg/what-we-know.ts), as plain lines in the page's own pattern (a
 * muted label, the value in the body ink), then one line with what is
 * missing. The same facts the customer's own AI reads. Nothing at all while
 * the bundle is read, when the read failed, or when it adds nothing. No
 * action here: the next step stays the item's own answers.
 */
export function WhatWeKnow({ context, shows, mailProvider = null }: { context: AffarContext | null; shows: ItemShows; mailProvider?: MailProvider }) {
  const t = useTranslations('inkorg')
  const tWork = useTranslations('inbox_workspace')
  const locale = useLocale()
  const doorName = useDoorName(mailProvider)
  const headingId = useId()
  const known = context ? whatWeKnow(context, shows) : null
  if (!known) return null

  const value = (row: KnownRow): { label: string; value: ReactNode } => {
    switch (row.kind) {
      case 'bank_row':
        return {
          label: t('bank_row_label'),
          value: [row.date ? shortDate(row.date, locale) : null, row.amount !== null ? formatCurrency(row.amount, row.currency) : null, row.text]
            .filter(Boolean)
            .join(' · '),
        }
      case 'document':
        return {
          label: t(`know_doc_${row.role}`),
          value: [
            row.doc_kind ? tWork(`doc_kind_${row.doc_kind}`) : null,
            row.seller,
            row.door ? doorName(row.door) : null,
            row.sender ? t('meta_from', { sender: row.sender }) : null,
            row.date ? shortDate(row.date, locale) : null,
          ]
            .filter(Boolean)
            .join(' · '),
        }
      case 'as_last_time':
        return { label: t('know_as_last_time'), value: t('know_as_last_time_value', { account: formatAccountWithName(row.account), count: row.seen_count }) }
      case 'facts':
        return {
          label: t('know_facts'),
          value: row.texts.map((fact, i) => (
            <span key={i}>
              {i > 0 && ' · '}
              <q>{fact}</q>
            </span>
          )),
        }
      case 'invoice': {
        const amount = row.remaining !== null ? t('know_invoice_left', { amount: formatCurrency(row.remaining, row.currency) }) : null
        return { label: t(`know_invoice_${row.side}_${row.via}`), value: [row.number, amount].filter(Boolean).join(', ') }
      }
      case 'proposal':
        return { label: t('know_proposal'), value: t(`know_proposal_${row.suggestion}`) }
      case 'own_transfer':
        return {
          label: t('know_transfer'),
          value: t(row.way === 'to' ? 'know_transfer_to' : 'know_transfer_from', {
            account: row.account_name ? `${row.account} ${row.account_name}` : row.account,
            date: shortDate(row.date, locale),
          }),
        }
      case 'period':
        return {
          label: t('know_period'),
          value: row.lock_date ? t('know_period_lock_date', { date: row.lock_date }) : t(`know_period_${row.status}`),
        }
    }
  }

  return (
    <section aria-labelledby={known.rows.length > 0 ? headingId : undefined} aria-label={known.rows.length > 0 ? undefined : t('know_missing')} className="space-y-2 animate-rise">
      {known.rows.length > 0 && (
        <h4 id={headingId} className="text-xs font-medium text-muted-foreground">
          {t('know_title')}
        </h4>
      )}
      <dl className="space-y-1 text-[13px]">
        {known.rows.map((row, i) => {
          const { label, value: shown } = value(row)
          return (
            // One sentence per line, as "Bokförs på" reads above it: the value runs on after its label.
            <div key={i}>
              <dt className="inline text-muted-foreground">{label}:</dt>{' '}
              <dd data-ph-mask="" className="inline [overflow-wrap:anywhere]">
                {shown}
              </dd>
            </div>
          )
        })}
        {known.missing.length > 0 && (
          <div>
            <dt className="inline text-muted-foreground">{t('know_missing')}:</dt>{' '}
            <dd className="inline">{known.missing.map((piece) => t(`know_missing_${piece}`)).join(' · ')}</dd>
          </div>
        )}
      </dl>
    </section>
  )
}
