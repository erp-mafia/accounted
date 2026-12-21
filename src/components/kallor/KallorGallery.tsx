'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useState } from 'react'
import { useTranslations } from 'next-intl'
import type { MailCallbackCode } from '@/components/extensions/general/mail-connections'
import { DoorMark } from '@/components/inkorg/door-icon'
import { Button } from '@/components/ui/button'
import { useCompany } from '@/contexts/CompanyContext'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { kallorSuggestion, type KallorGroupId } from '@/lib/kallor/sources'
import { cameFromForPage, withCameFrom } from '@/lib/navigation/came-from'
import { persistUiState } from '@/lib/ui-state/client'
import { KallorSourcesProvider, useKallorSources } from './KallorSources'
import { MailboxesHelp, MailCallbackLine } from './MailboxTiles'
import { KallorTileFor } from './source-tiles'
import { SOURCE_GRID_CLASS, SourceTileSkeleton } from './SourceTile'

const GROUP_ORDER: readonly KallorGroupId[] = ['money', 'documents', 'sales', 'authorities']

/** How Google's consent screen came back, read once by the page that the callback lands on (Vägar in). */
export interface KallorMailCallback {
  notice: Exclude<MailCallbackCode, 'connected'> | null
  connectionId: string | null
  justConnected: boolean
}

/**
 * Källor: every way money and underlag come into the company, as logo tiles
 * in four groups (lib/kallor/sources.ts decides which, and their order).
 * One component for both places it opens: Inställningar › Källor and, where
 * the decision inbox is on, Att göra › Källor. Each tile runs what its row
 * on Vägar in or Kopplingar ran; nothing connects any other way.
 *
 * `hintClosed`: the person put off the one suggestion over the tiles
 * (ui_state.kallor_hint_closed), read by the page.
 */
export function KallorGallery({ hintClosed = false, mailCallback = null }: { hintClosed?: boolean; mailCallback?: KallorMailCallback | null }) {
  return (
    <KallorSourcesProvider>
      <KallorGalleryBody hintClosed={hintClosed} mailCallback={mailCallback} />
    </KallorSourcesProvider>
  )
}

function KallorGalleryBody({ hintClosed, mailCallback }: { hintClosed: boolean; mailCallback: KallorMailCallback | null }) {
  const t = useTranslations('kallor')
  const { groups, ready } = useKallorSources()
  const { isSandbox } = useCompany()
  const mailOffered = ENABLED_EXTENSION_IDS.has('mail') && !isSandbox

  return (
    <div className="space-y-8">
      {mailCallback ? (
        <MailCallbackLine notice={mailCallback.notice} callbackConnectionId={mailCallback.connectionId} justConnected={mailCallback.justConnected} />
      ) : null}
      <KallorSuggestionBand hintClosed={hintClosed} />
      {GROUP_ORDER.map((id) => {
        const group = groups.find((g) => g.id === id)
        if (ready[id] && !group) return null
        return (
          <section key={id} aria-labelledby={`kallor-${id}`} className="space-y-3">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <h2 id={`kallor-${id}`} className="flex items-center gap-2 text-[15px] font-medium text-strong">
                {t(`group_${id}`)}
                {id === 'documents' && mailOffered ? <MailboxesHelp /> : null}
              </h2>
              <p className="text-[13px] text-muted-foreground">{t(`group_${id}_line`)}</p>
            </div>
            <div className={SOURCE_GRID_CLASS}>
              {ready[id] && group
                ? group.tiles.map((tile) => <KallorTileFor key={tile.key} tile={tile} />)
                : [0, 1, 2].map((n) => <SourceTileSkeleton key={n} />)}
            </div>
          </section>
        )
      })}
    </div>
  )
}

/**
 * The one suggestion over the tiles (kallorSuggestion), from a fact the page
 * read anyway: a company that sends e-invoices and does not receive them is
 * offered receiving, on the Peppol page. "Inte nu" puts it off for this
 * person and company.
 */
function KallorSuggestionBand({ hintClosed }: { hintClosed: boolean }) {
  const pathname = usePathname()
  const t = useTranslations('kallor')
  const { company } = useCompany()
  const { peppol } = useKallorSources()
  const [closed, setClosed] = useState(hintClosed)
  const suggestion = kallorSuggestion({ peppol, closed })
  if (suggestion !== 'peppol_receive') return null

  function close() {
    setClosed(true)
    if (company?.id) persistUiState({ kallor_hint_closed: { [company.id]: new Date().toISOString() } })
  }

  return (
    <section aria-label={t('suggestion_label')} className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg bg-control p-4 shadow-raised animate-rise">
      <DoorMark door="peppol" size={40} />
      <div className="min-w-0 flex-1 basis-64">
        <p className="text-[13px] font-medium text-strong">{t('suggestion_peppol_title')}</p>
        <p className="text-xs text-muted-foreground">{t('suggestion_peppol_body')}</p>
      </div>
      <div className="flex items-center gap-2">
        <Button asChild variant="outline">
          <Link href={withCameFrom('/settings/peppol', cameFromForPage(pathname))}>{t('peppol_receive_action')}</Link>
        </Button>
        <Button type="button" variant="ghost" onClick={close}>
          {t('not_now')}
        </Button>
      </div>
    </section>
  )
}
