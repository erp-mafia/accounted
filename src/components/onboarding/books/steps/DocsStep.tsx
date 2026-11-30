'use client'

import { useCallback, useState } from 'react'
import { useTranslations } from 'next-intl'
import { InkText } from '@/components/onboarding/journey/ink'
import { Button } from '@/components/ui/button'
import { MailboxList } from '@/components/inkorg/AddMailboxDialog'
import type { KivraActivationEvent } from '@/components/inkorg/use-kivra-activation'
import { useBranding } from '@/lib/branding/brand-context'
import type { MailboxDoor } from '@/lib/inkorg/mailboxes'
import type { BooksCtx } from '../context'
import { SkvHandshake } from '../ui/SkvHandshake'
import { useCountUp } from '../ui/use-count-up'

/**
 * The company's digital mailbox, connected without leaving the page. The
 * inbox address, WhatsApp and Gmail stay out: they are set up from Inkorg.
 */
const DOCS_DOORS: readonly MailboxDoor[] = ['kivra', 'billo']

/** Where the Kivra activation stands on this step: the list, away at Kivra, Kivra confirmed, the mailbox read. */
type KivraStage = 'list' | 'away' | 'back' | 'done'

/**
 * Underlagen: where receipts and invoices arrive, the mailbox rows inline.
 * Shown only to a company Kivra or Billo can serve (BooksFlags.hasDocs); a
 * company that already has its mailbox at Kivra is offered Kivra alone.
 *
 * Connecting Kivra plays the stamp the Skatteverket step plays: while the
 * person activates Accounted in Kivra's tab, Kivra's icon waits on its chip
 * with the slow dashed ring; when Kivra confirms (the row watches by itself,
 * use-kivra-activation) one stroke closes the ring, the check lands, the
 * title inks "Kivra är kopplad." and the documents the first run brought
 * count up underneath. The list stays mounted under the stage, so its row
 * keeps watching.
 */
export function DocsStep({ ctx }: { ctx: BooksCtx }) {
  const t = useTranslations('books')
  const { appName } = useBranding()
  const [stage, setStage] = useState<KivraStage>('list')
  const [fetched, setFetched] = useState<{ filed: number; more: boolean } | null>(null)

  const onKivra = useCallback((event: KivraActivationEvent) => {
    if (event.type === 'away') setStage('away')
    else if (event.type === 'arrived') setStage('back')
    else {
      setFetched({ filed: event.filed, more: event.more })
      setStage('done')
    }
  }, [])

  const connected = stage === 'back' || stage === 'done'
  return (
    <div className="jny-qstep">
      <h1 className="jny-qtitle">
        <InkText text={connected ? t('docs_kivra_title_done') : t('docs_title')} />
      </h1>
      {stage === 'list' ? <p className="agent-lead">{t('docs_sub')}</p> : null}
      <div className="docs-list" hidden={stage !== 'list'}>
        <MailboxList
          doors={DOCS_DOORS}
          receiveOnly
          oneDigitalMailbox
          connectVariant="outline"
          connectLabel={t('docs_connect')}
          onKivraActivation={onKivra}
        />
      </div>
      {stage !== 'list' ? (
        <SkvHandshake phase={stage} holdText={stage === 'away' ? t('docs_kivra_hold', { appName }) : ''} mark="kivra" />
      ) : null}
      {stage === 'done' && fetched ? <KivraFetched filed={fetched.filed} more={fetched.more} /> : null}
      <div className="jny-qactions">
        {stage === 'away' ? (
          <Button variant="ghost" className="text-muted-foreground" onClick={() => setStage('list')}>
            {t('docs_kivra_back')}
          </Button>
        ) : (
          <Button size="lg" onClick={() => ctx.dispatch({ type: 'AFTER_DOCS', flags: ctx.flags })}>
            {t('continue')}
          </Button>
        )}
      </div>
    </div>
  )
}

/** Under the stamp: the documents Kivra's mailbox held, counting up, or one line when it held none yet. */
function KivraFetched({ filed, more }: { filed: number; more: boolean }) {
  const tInkorg = useTranslations('inkorg')
  const shown = useCountUp(filed, 700)
  return (
    <div className="skv-result">
      {filed > 0 ? (
        <p className="saldo">
          <b>{shown}</b>
          <span>{tInkorg('kivra_moment_fetched', { count: filed })}</span>
        </p>
      ) : (
        <p className="skv-next">{tInkorg(more ? 'kivra_moment_later' : 'kivra_moment_none')}</p>
      )}
      {filed > 0 && more ? <p className="skv-next">{tInkorg('digital_sync_more')}</p> : null}
    </div>
  )
}
