'use client'

import { useState } from 'react'
import dynamic from 'next/dynamic'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { PaneContext } from '../pane-context'
import { PaneActions, PaneHead } from '../pane-parts'

// The dialogs Att bokföra opens a skattekonto event in, loaded when one is opened.
const SkattekontoBookDialog = dynamic(() => import('@/components/skattekonto/SkattekontoBookDialog'))
const SkattekontoMatchDialog = dynamic(() => import('@/components/skattekonto/SkattekontoMatchDialog').then((mod) => mod.SkattekontoMatchDialog))

/**
 * A skattekonto event Skatteverket carried out and no verifikat holds yet,
 * with Bokför: the skattekonto's own booking dialog, and from it the match
 * to a verifikat that already books it, as Att bokföra opens them.
 */
export default function SkattekontoPane({ skattekontoId, ctx }: { skattekontoId: string; ctx: PaneContext }) {
  const t = useTranslations('decision_inbox')
  const tList = useTranslations('to_book_list')
  const skattekonto = ctx.read.toBook.skattekonto
  const event = skattekonto.rows.find((r) => r.id === skattekontoId) ?? null
  const [open, setOpen] = useState<'book' | 'match' | null>(null)
  if (!event) return <p className="text-[13px] text-muted-foreground">{t('row_gone')}</p>

  return (
    <div className="space-y-6">
      <PaneHead
        name={event.transaktionstext || tList('unnamed')}
        meta={[formatDate(event.transaktionsdatum), tList('payment_skattekonto')].join(' · ')}
        amount={formatCurrency(event.belopp_skatteverket)}
      />
      <PaneActions>
        <Button onClick={() => setOpen('book')} disabled={!ctx.canWrite}>
          {t('book')}
        </Button>
      </PaneActions>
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
    </div>
  )
}
