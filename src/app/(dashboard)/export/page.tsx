'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { ArrowDownTrayIcon } from '@/components/icons'
import { FullArchiveDialog } from '@/components/import/FullArchiveDialog'
import { ImportRow } from '@/components/import/ImportRow'
import { SieExportFields, useSieExportForm } from '@/components/import/SieExportForm'
import { Button } from '@/components/ui/button'
import { HelpPopover } from '@/components/ui/help-popover'
import { PageHeader } from '@/components/ui/page-header'
import { ViewerLock } from '@/components/ui/viewer-lock'
import { useCompany } from '@/contexts/CompanyContext'
import CloudBackupCard from '@/extensions/general/cloud-backup/components/CloudBackupCard'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'

/**
 * Taking the books out: the SIE file as a form on the page, with its download
 * as the page's one primary, then the complete archive and the cloud sync as
 * rows. Reading the books out changes nothing, so a read-only member exports
 * too; the routes decide who may (the archive is the owner's and admins').
 */
export default function ExportPage() {
  const { role } = useCompany()
  const t = useTranslations('import')
  // The top bar says what the menu row says (design.md convention 2).
  const tNav = useTranslations('nav')
  const tCommon = useTranslations('common')
  const sie = useSieExportForm()
  const [archiveDialogOpen, setArchiveDialogOpen] = useState(false)
  const [cloudOpen, setCloudOpen] = useState(false)
  const hasCloudBackup = ENABLED_EXTENSION_IDS.has('cloud-backup')

  // A link names its row by fragment: #full-archive opens the archive
  // dialog, #cloud-backup unfolds the cloud panel and scrolls to it (a sent
  // backup alert and the provider's sign-in both land there), and
  // #sie-export is the form the page opens on.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const fragment = window.location.hash
    if (fragment === '#full-archive') {
      setArchiveDialogOpen(true)
    } else if (fragment === '#cloud-backup') {
      setCloudOpen(true)
      setTimeout(() => {
        document.querySelector(fragment)?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      }, 80)
    }
  }, [])

  return (
    <div className="space-y-8">
      <PageHeader
        title={tNav('v3_export')}
        help={
          <HelpPopover>
            <p>{t('export_help_text')}</p>
          </HelpPopover>
        }
        action={
          <Button size="toolbar" onClick={sie.save} disabled={!sie.canSave} loading={sie.pending}>
            {!sie.pending && <ArrowDownTrayIcon className="h-4 w-4" />}
            {t('export_sie_button')}
          </Button>
        }
      />

      <section id="sie-export" className="scroll-mt-24 space-y-4">
        <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('export_sie_title')}</h2>
        <SieExportFields form={sie} />
      </section>

      {/* The full-archive route is owner/admin-only (double-checked
          server-side), so the row hides for members and viewers instead of
          offering a download that can only 403. */}
      {(role === 'owner' || role === 'admin' || hasCloudBackup) && (
        <div>
          <div className="stagger-enter">
            {(role === 'owner' || role === 'admin') && (
              <ImportRow
                id="full-archive"
                title={t('export_archive_title')}
                action={t('tab_export')}
                icon="download"
                sub={t('export_archive_description')}
                onClick={() => setArchiveDialogOpen(true)}
              />
            )}
            {hasCloudBackup && (
              <ImportRow
                title={t('cloud_row_title')}
                action={tCommon('open')}
                sub={t('cloud_row_description')}
                expanded={cloudOpen}
                onClick={() => setCloudOpen((v) => !v)}
              />
            )}
          </div>
          {hasCloudBackup && cloudOpen && (
            <div id="cloud-backup" className="mt-6 scroll-mt-24">
              <ViewerLock>
                <CloudBackupCard />
              </ViewerLock>
            </div>
          )}
        </div>
      )}

      {/* Full archive (SIE + reports + all documents) in a small dialog. */}
      <FullArchiveDialog open={archiveDialogOpen} onOpenChange={setArchiveDialogOpen} />
    </div>
  )
}
