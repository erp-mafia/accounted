'use client'

import dynamic from 'next/dynamic'
import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ArrowTopRightOnSquareIcon } from '@/components/icons'
import { Button, type ButtonProps } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import {
  canAddPortal,
  purchaseDisplay,
  type AiHandoff,
  type MissingAction,
  type MissingDecision,
  type MissingPurchase,
  type UnderlagRoute,
} from '@/lib/inkorg/missing'
import { formatCurrency } from '@/lib/utils'
import { shortDate } from '@/lib/inkorg/dates'
import { BrandMark } from '@/components/parties/BrandMark'
import { FetchWithAiButton } from './FetchWithAiButton'
import { PortalLinkForm } from './PortalLinkForm'
import { useAffarContext } from './use-affar-context'
import { FOCUS_DROP_SHEET_CLASS, FocusDesk, UnderlagDropSheet, useUnderlagDrop } from './FocusDesk'

// Loaded on demand: the section reads its facts after the item, so it never has to be in the first view's bundle.
const WhatWeKnow = dynamic(() => import('./WhatWeKnow').then((mod) => mod.WhatWeKnow), { ssr: false })

/**
 * One purchase without underlag in focus, laid out like a document in
 * focus: where the document goes on the left (here the place to drop it,
 * which a tap opens the camera or the files from on a phone), on the right
 * who was paid, the one question, the line that says where the underlag
 * will come from, and at most three answers. The whole stage takes a
 * dropped file. On a phone the question comes first.
 *
 * Under the answers of a purchase with no portal, one quiet link says the
 * invoice is in a portal: it opens the one field for the link in place, and
 * saving it makes the portal the purchase's first answer, and the answer of
 * every other purchase from the same supplier.
 */
export function MissingFocusStage({
  purchase,
  decision,
  handoff,
  busy,
  finishing,
  onFiles,
  onAddPortal,
  canWrite = true,
  failure = null,
}: {
  purchase: MissingPurchase
  decision: MissingDecision
  handoff: AiHandoff | null
  /** Its file is on its way. */
  busy: boolean
  /** It just got its underlag: "Klart" sits over it while it leaves. */
  finishing: boolean
  onFiles: (files: File[]) => void
  /** Saves the purchase's supplier as a portal at this link; resolves null when it was saved, or why not. */
  onAddPortal?: (url: string) => Promise<string | null>
  /** Why its last file was refused (too large, unreadable): one red line under the actions. */
  failure?: string | null
  /** False for a read-only member: no file can be chosen or dropped. */
  canWrite?: boolean
}) {
  const t = useTranslations('inkorg')
  const tCommon = useTranslations('common')
  const lockedTitle = canWrite ? undefined : tCommon('viewer_disabled_tooltip')
  const locale = useLocale()
  const [addingPortal, setAddingPortal] = useState(false)
  const portalOffered = !!onAddPortal && decision.route.kind !== 'portal' && canAddPortal(purchase)
  const { name, vendor, bankText } = purchaseDisplay(purchase)
  const date = shortDate(purchase.date, locale)
  const meta = [date, bankText].filter(Boolean).join(' · ')
  // What we know about the purchase, by its bank row: shown when it adds to the header and the question.
  const affar = useAffarContext('transaction_id', purchase.id, true)

  // A file dropped anywhere on the stage, or the picker: the purchase's underlag.
  const drop = useUnderlagDrop({ busy, canWrite, onFiles })
  const chooseFile = drop.chooseFile

  const variantAt = (index: number): ButtonProps['variant'] => (index === 0 ? 'default' : index === 1 ? 'outline' : 'ghost')
  // Two pills side by side from a tablet up, stacked on a phone; a third is a quiet text button under them.
  const widthAt = (index: number) => (index < 2 ? 'w-full sm:w-auto' : undefined)

  function renderAction(action: MissingAction, index: number) {
    const variant = variantAt(index)
    const width = widthAt(index)
    switch (action) {
      case 'open_portal':
        return decision.route.kind === 'portal' ? (
          <Button key={action} asChild variant={variant} className={width}>
            <a href={decision.route.url} target="_blank" rel="noopener noreferrer">
              {t('action_open_portal', { vendor: decision.route.vendor })}
              <ArrowTopRightOnSquareIcon aria-hidden="true" className="ml-1 h-3.5 w-3.5" />
            </a>
          </Button>
        ) : null
      case 'choose_file':
        return (
          <Button key={action} variant={variant} className={width} onClick={chooseFile} loading={busy} disabled={!canWrite} title={lockedTitle}>
            <span className="pointer-coarse:hidden">{t('action_upload')}</span>
            <span className="hidden pointer-coarse:inline">{t('action_upload_phone')}</span>
          </Button>
        )
      case 'fetch_with_ai':
      case 'connect_ai':
        return <FetchWithAiButton key={action} clients={handoff?.clients ?? []} variant={variant} className={width} />
    }
  }

  return (
    <FocusDesk
      {...drop.dropHandlers}
      finishing={finishing}
      sheet={
        <>
          {drop.input}
          <UnderlagDropSheet
            drop={drop}
            busy={busy}
            canWrite={canWrite}
            caption={`${formatCurrency(Math.abs(purchase.amount), purchase.currency)} · ${date}`}
            className={FOCUS_DROP_SHEET_CLASS}
          />
        </>
      }
    >
      <header className="flex items-start gap-3 border-b-hairline pb-6">
        <BrandMark name={name ?? '?'} vendor={vendor} variant="mark" size={40} logoUrl={purchase.logo_url} />
        <div className="min-w-0 flex-1">
          <h2 data-ph-mask="" className="text-2xl leading-8 tracking-[-0.02em] [overflow-wrap:anywhere] sm:text-3xl sm:leading-9">
            {name ?? t('missing_unknown')}
          </h2>
          <p data-ph-mask="" className="mt-1 truncate text-xs text-muted-foreground">
            {meta}
          </p>
        </div>
        <p data-ph-mask="" className="shrink-0 pt-1 font-display text-2xl leading-8 tracking-[-0.02em] tabular-nums">
          {formatCurrency(Math.abs(purchase.amount), purchase.currency)}
        </p>
      </header>

      <section aria-labelledby={`q-${purchase.id}`} className="space-y-6">
        <div className="space-y-3">
          <h3 id={`q-${purchase.id}`} className="text-2xl leading-8 tracking-[-0.02em]">
            {t('q_missing')}
          </h3>
          <RouteEvidence route={decision.route} />
        </div>
        {decision.actions.length > 0 && (
          <div className="space-y-2">
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">{decision.actions.slice(0, 2).map(renderAction)}</div>
            {decision.actions.length > 2 && (
              <div className="flex">{decision.actions.slice(2).map((action, i) => renderAction(action, i + 2))}</div>
            )}
          </div>
        )}
        <RowFailure className="-mt-4">{failure}</RowFailure>
        {portalOffered &&
          onAddPortal &&
          (addingPortal ? (
            <PortalLinkForm
              onSave={async (url) => {
                const failure = await onAddPortal(url)
                if (!failure) setAddingPortal(false)
                return failure
              }}
              onCancel={() => setAddingPortal(false)}
            />
          ) : (
            <div className="flex">
              <button type="button" onClick={() => setAddingPortal(true)} className={QUIET_LINK_CLASS}>
                {t('portal_add')}
              </button>
            </div>
          ))}
      </section>

      <WhatWeKnow context={affar} shows={{ view: 'purchase', bankRowShown: true }} />
    </FocusDesk>
  )
}

/** The one line under the question: where the underlag will come from, where the app knows. */
function RouteEvidence({ route }: { route: UnderlagRoute }) {
  const t = useTranslations('inkorg')
  switch (route.kind) {
    case 'portal':
      return (
        <p className="text-[13px] text-muted-foreground">
          {t('ev_missing_portal', { vendor: route.vendor })}
          {route.note ? ` ${route.note}` : ''}
        </p>
      )
    case 'photo':
      return (
        <p className="text-[13px] text-muted-foreground">
          {route.whatsapp ? t('ev_missing_photo_whatsapp') : t('ev_missing_photo')}
        </p>
      )
    case 'intake':
      return (
        <p data-ph-mask="" className="text-[13px] text-muted-foreground">
          {t('ev_missing_intake', { address: route.address })}
        </p>
      )
    case 'unknown':
      return null
  }
}
