import { getTranslations } from 'next-intl/server'
import { getAllExtensions } from '@/lib/extensions/sectors'
import { PageHeader } from '@/components/ui/page-header'
import ExtensionCard from '@/components/extensions/ExtensionCard'
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'

export default async function ExtensionsPage() {
  const t = await getTranslations('extensions')
  const tSettings = await getTranslations('settings_nav')
  const extensions = getAllExtensions()

  return (
    <div className="space-y-8">
      {/* Tillägg sits beside the connections, under Källor (V7 coverage). */}
      <PageHeader title={t('page_title')} parent={{ label: tSettings('ways_in'), href: WAYS_IN_HREF }} />

      <section>
        <h2 className="text-xs text-muted-foreground mb-4 font-medium">
          {t('sector_general_name')}
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 stagger-enter">
          {extensions.map(ext => (
            <ExtensionCard key={ext.slug} extension={ext} />
          ))}
        </div>
      </section>
    </div>
  )
}
