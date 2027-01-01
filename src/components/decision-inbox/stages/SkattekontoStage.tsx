'use client'

import { useState } from 'react'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { useToast } from '@/components/ui/use-toast'
import { FocusDesk } from '@/components/inkorg/FocusDesk'
import { requestSkattekontoDraft, type SkattekontoHeld } from '@/components/skattekonto/request-skattekonto-draft'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { StageContext } from '../stage-context'
import { PaneHead, STAGE_ACTION_WIDTH, StageActions, StageEvidence, StageLink, StageLinks, StageQuestion } from '../stage-parts'

// The dialogs Att bokföra opens a skattekonto event in, loaded when one is opened.
const SkattekontoBookDialog = dynamic(() => import('@/components/skattekonto/SkattekontoBookDialog'))
const SkattekontoMatchDialog = dynamic(() => import('@/components/skattekonto/SkattekontoMatchDialog').then((mod) => mod.SkattekontoMatchDialog))

/**
 * A skattekonto event Skatteverket carried out and no verifikat holds yet:
 * its head says all Skatteverket's record holds (the day, the text, the
 * amount), so no sheet repeats it beside the answers; under it the step the
 * skattekonto's own read steers to, named for its outcome: Koppla to the
 * verifikat that already books it (its match suggestion), else Bokför
 * against the account its rule names, each in the skattekonto's own dialog,
 * as Att bokföra opens them. The other one, and the skattekonto page, are
 * the quiet ways to change course. So is Ändra kontering, for a rule that
 * names the wrong account: it opens the event as an editable draft, the same
 * one the dialog's "Öppna som utkast" makes, and nothing is booked until the
 * person books the draft.
 */
export default function SkattekontoStage({ skattekontoId, ctx }: { skattekontoId: string; ctx: StageContext }) {
  const t = useTranslations('decision_inbox')
  const tList = useTranslations('to_book_list')
  const tInkorg = useTranslations('inkorg')
  const tDialog = useTranslations('skv_book_dialog')
  const router = useRouter()
  const { toast } = useToast()
  const skattekonto = ctx.read.toBook.skattekonto
  const event = skattekonto.rows.find((r) => r.id === skattekontoId) ?? null
  const [open, setOpen] = useState<'book' | 'match' | null>(null)
  const [drafting, setDrafting] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  // The ledger already holds the event: the dialog opens on that answer instead of a draft.
  const [held, setHeld] = useState<SkattekontoHeld | null>(null)
  if (!event) return <p className="text-[13px] text-muted-foreground">{t('row_gone')}</p>

  const amount = formatCurrency(event.belopp_skatteverket)
  const match = event.match_suggestion ?? null
  const rule = event.booking_suggestion ?? null
  const voucher = match ? formatVoucher(match) : null
  const ruleAccount = rule ? [rule.account, rule.account_name].filter(Boolean).join(' ') : null

  const openDialog = (which: 'book' | 'match') => {
    setHeld(null)
    setFailure(null)
    setOpen(which)
  }

  async function changePosting() {
    if (drafting) return
    setDrafting(true)
    setFailure(null)
    try {
      const answer = await requestSkattekontoDraft(skattekontoId)
      if (answer.kind === 'draft') {
        toast({ title: tDialog('draft_created_title'), description: tDialog('draft_created_description') })
        router.push(`/bookkeeping/${answer.entryId}`)
      } else if (answer.kind === 'refused') {
        setFailure(getErrorMessage(answer.body, { statusCode: answer.status }))
      } else {
        setHeld(answer)
        setOpen('book')
      }
    } catch (err) {
      setFailure(getErrorMessage(err))
    } finally {
      setDrafting(false)
    }
  }

  return (
    <FocusDesk sheet={null}>
      <PaneHead
        skatteverket
        name={event.transaktionstext || tList('unnamed')}
        meta={[formatDate(event.transaktionsdatum), tList('payment_skattekonto')].join(' · ')}
        amount={amount}
      />
      <StageQuestion id={ctx.row.key} question={t('q_skattekonto')} evidence={<StageEvidence>{t('ev_skattekonto')}</StageEvidence>}>
        <StageActions>
          {voucher ? (
            <Button className={STAGE_ACTION_WIDTH} onClick={() => openDialog('match')} disabled={!ctx.canWrite || drafting}>
              {t('match_to', { what: voucher })}
            </Button>
          ) : (
            <Button className={STAGE_ACTION_WIDTH} onClick={() => openDialog('book')} disabled={!ctx.canWrite || drafting}>
              {ruleAccount ? t('skv_book_on', { account: ruleAccount }) : t('review_and_book')}
            </Button>
          )}
        </StageActions>
        <StageLinks>
          {ctx.canWrite &&
            (voucher ? (
              <StageLink onClick={() => openDialog('book')}>{t('book_instead')}</StageLink>
            ) : (
              <>
                {rule && (
                  <StageLink disabled={drafting} onClick={() => void changePosting()}>
                    {tInkorg('action_change_accounts')}
                  </StageLink>
                )}
                <StageLink disabled={drafting} onClick={() => openDialog('match')}>
                  {t('link_existing')}
                </StageLink>
              </>
            ))}
          <StageLink href="/skattekonto">{t('open_skattekonto')}</StageLink>
        </StageLinks>
        <RowFailure>{failure}</RowFailure>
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
          draftHeld={held ?? undefined}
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
