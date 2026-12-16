'use client'

import { Suspense, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { OpenOnParam } from '@/components/ui/open-on-param'
import { useTranslations } from 'next-intl'
import { ArrowUpTrayIcon, LockClosedIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { HelpPopover } from '@/components/ui/help-popover'
import { PageHeader } from '@/components/ui/page-header'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { isFolderKey } from '@/lib/arkiv/folders'
import { createRefreshCoalescer } from '@/lib/arkiv/refresh-coalescer'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { ArkivSearch, SEARCH_MIN } from './ArkivSearch'
import { ArkivFolders, ArkivYearPicker, openInPlace } from './ArkivFolders'
import { UploadDrop } from './UploadDrop'

/**
 * /arkiv: the header with upload, the search field, then every document in
 * folders (ArkivFolders). `?folder=` is the folder that is open: its name is
 * the title, under Arkiv. A search covers the whole archive, so while one is
 * on the hits stand where the folders were and the title is Arkiv again;
 * `?q=` opens the page searching, so a link can land here with a question
 * ready. The search field sits right under the top
 * bar, so the header carries no "Sök" button of its own, and the way to ask
 * through the person's own assistant lives behind the "?" (convention 7).
 */
function ArkivHomeInner() {
  const t = useTranslations('arkiv')
  const tNav = useTranslations('nav')
  const params = useSearchParams()
  // A viewer uploads nothing: the button is locked and ?upload opens nothing.
  const { canWrite } = useCanWrite()
  const [uploading, setUploading] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  // Each landed upload asks the folders to reload; a batch of files gives one reload, not one per file (J17).
  const refresh = useMemo(() => createRefreshCoalescer(() => setRefreshKey((k) => k + 1), { wait: 1500, maxWait: 8000 }), [])
  useEffect(() => () => refresh.cancel(), [refresh])
  const [query, setQuery] = useState(params.get('q') ?? '')
  const searching = query.trim().length >= SEARCH_MIN
  const named = params.get('folder')
  const folder = !searching && named && isFolderKey(named) ? named : null
  const [year, setYear] = useState('all')

  return (
    <div className="space-y-6">
      {/* ?upload opens the drop zone: the Dokument area's create button links here. */}
      {canWrite && <OpenOnParam param="upload" onOpen={() => setUploading(true)} />}
      <PageHeader
        parent={folder ? { label: tNav('v3_archive'), href: '/arkiv', onClick: openInPlace } : undefined}
        title={folder ? t(`folder_${folder}` as never) : t('home_title')}
        help={
          <HelpPopover>
            <p>{t('home_help')}</p>
            <p className="mt-2">
              {t('search_ask_lead')}{' '}
              <Link href="/settings/api" className={`${QUIET_LINK_CLASS} text-foreground`}>
                {t('search_ask_link')}
              </Link>
              {t('search_ask_tail')}
            </p>
          </HelpPopover>
        }
        action={
          <Button
            size="toolbar"
            disabled={!canWrite}
            title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            onClick={() => setUploading((v) => !v)}
            aria-expanded={uploading}
          >
            {canWrite ? <ArrowUpTrayIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
            {t('action_upload')}
          </Button>
        }
      />
      <ArkivSearch
        query={query}
        onQueryChange={setQuery}
        // The year narrows the folders, not a search: it steps aside while one is on.
        filters={searching ? undefined : <ArkivYearPicker year={year} onYear={setYear} />}
      />
      {uploading && canWrite && <UploadDrop onLanded={refresh.trigger} />}
      {!searching && <ArkivFolders folder={folder} refreshKey={refreshKey} year={year} onShowAllYears={() => setYear('all')} />}
    </div>
  )
}

export function ArkivHome() {
  // useSearchParams needs a Suspense boundary on a server-rendered page.
  return (
    <Suspense fallback={null}>
      <ArkivHomeInner />
    </Suspense>
  )
}
