'use client'

import { useState } from 'react'
import dynamic from 'next/dynamic'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { FocusDesk } from '@/components/inkorg/FocusDesk'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { StageContext } from '../stage-context'
import { PaneHead, RecordLine, RecordSheet, STAGE_ACTION_WIDTH, StageActions, StageEvidence, StageLink, StageLinks, StageQuestion } from '../stage-parts'

// The dialogs Att bokföra opens a skattekonto event in, loaded when one is opened.
const SkattekontoBookDialog = dynamic(() => import('@/components/skattekonto/SkattekontoBookDialog'))
const SkattekontoMatchDialog = dynamic(() => import('@/components/skattekonto/SkattekontoMatchDialog').then((mod) => mod.SkattekontoMatchDialog))

/**
 * A skattekonto event Skatteverket carried out and no verifikat holds yet:
 * Skatteverket's own record on the left; on the right the step the
 * skattekonto's own read steers to, named for its outcome: Koppla to the
 * verifikat that already books it (its match suggestion), else Bokför
 * against the account its rule names, each in the skattekonto's own dialog,
 * as Att bokföra opens them. The other one, and the skattekonto page, are
 * the quiet ways to change course.
 */
export default function SkattekontoStage({ skattekontoId, ctx }: { skattekontoId: string; ctx: StageContext }) {
  const t = useTranslations('decision_inbox')
  const tList = useTranslations('to_book_list')
  const skattekonto = ctx.read.toBook.skattekonto
  const event = skattekonto.rows.find((r) => r.id === skattekontoId) ?? null
  const [open, setOpen] = useState<'book' | 'match' | null>(null)
  if (!event) return <p className="text-[13px] text-muted-foreground">{t('row_gone')}</p>

  const amount = formatCurrency(event.belopp_skatteverket)
  const match = event.match_suggestion ?? null
  const rule = event.booking_suggestion ?? null
  const voucher = match ? formatVoucher(match) : null
  const ruleAccount = rule ? [rule.account, rule.account_name].filter(Boolean).join(' ') : null
  return (
    <FocusDesk
      sheet={
        <RecordSheet label={t('record_skattekonto')}>
          <RecordLine label={t('record_date')} value={formatDate(event.transaktionsdatum)} />
          <RecordLine label={t('record_text')} value={event.transaktionstext} />
          <RecordLine label={t('record_amount')} value={amount} strong />
        </RecordSheet>
      }
    >
      <PaneHead name={event.transaktionstext || tList('unnamed')} meta={[formatDate(event.transaktionsdatum), tList('payment_skattekonto')].join(' · ')} amount={amount} />
      <StageQuestion id={ctx.row.key} question={t('q_skattekonto')} evidence={<StageEvidence>{t('ev_skattekonto')}</StageEvidence>}>
        <StageActions>
          {voucher ? (
            <Button className={STAGE_ACTION_WIDTH} onClick={() => setOpen('match')} disabled={!ctx.canWrite}>
              {t('match_to', { what: voucher })}
            </Button>
          ) : (
            <Button className={STAGE_ACTION_WIDTH} onClick={() => setOpen('book')} disabled={!ctx.canWrite}>
              {ruleAccount ? t('skv_book_on', { account: ruleAccount }) : t('book')}
            </Button>
          )}
        </StageActions>
        <StageLinks>
          {ctx.canWrite &&
            (voucher ? (
              <StageLink onClick={() => setOpen('book')}>{t('book_instead')}</StageLink>
            ) : (
              <StageLink onClick={() => setOpen('match')}>{t('link_existing')}</StageLink>
            ))}
          <StageLink href="/skattekonto">{t('open_skattekonto')}</StageLink>
        </StageLinks>
      </StageQuestion>
      {open === 'book' && (
        <SkattekontoBookDialog
          row={event}
          skattekontoAccount={skattekonto.account}
          open
          onOpenChange={(next) => {
            if (!next) setOpen(null)
          }}
          onBooked={() => {
            setOpen(null)
            void ctx.handled('skattekonto')
          }}
          onMatch={() => setOpen('match')}
          onLinked={() => void ctx.handled('skattekonto')}
        />
      )}
      {open === 'match' && (
        <SkattekontoMatchDialog
          row={event}
          open
          onClose={() => setOpen(null)}
          onMatched={() => {
            setOpen(null)
            void ctx.handled('skattekonto')
          }}
          skattekontoAccount={skattekonto.account}
        />
      )}
    </FocusDesk>
  )
}
