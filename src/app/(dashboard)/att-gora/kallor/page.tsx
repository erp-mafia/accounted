import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import { KallorGallery } from '@/components/kallor/KallorGallery'
import { HelpPopover } from '@/components/ui/help-popover'
import { PageHeader } from '@/components/ui/page-header'
import { isDecisionInboxEnabled } from '@/lib/env/att-gora-list-switch'
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'
import { readKallorHintClosed } from '../../kallor-ui-state'
import { getDashboardAuthContext, getDashboardCompanyId, redirectInvoicerOffPage } from '../../request-context'

/**
 * Att göra › Källor: the Källor gallery inside Att göra, beside the Inkorg it
 * fills, where the decision inbox is on (isDecisionInboxEnabled). Elsewhere
 * Källor lives under Inställningar, and the address goes there.
 */
export default async function KallorRoute() {
  const [{ user }, companyId] = await Promise.all([getDashboardAuthContext(), getDashboardCompanyId(), redirectInvoicerOffPage()])
  if (!user) redirect('/login')
  if (!companyId || !isDecisionInboxEnabled(companyId)) redirect(WAYS_IN_HREF)
  const [t, hintClosed] = await Promise.all([getTranslations('kallor'), readKallorHintClosed()])
  return (
    <div className="space-y-4">
      <PageHeader title={t('title')} help={<HelpPopover>{t('intro')}</HelpPopover>} />
      <KallorGallery hintClosed={hintClosed} />
    </div>
  )
}
