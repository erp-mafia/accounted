import { useTranslations } from 'next-intl'
import { INK2_OUTSIDE_FILE_ITEMS } from '@/lib/reports/ink2/outside-file'

/** The notice's heading: what the file lacks, and what is sent from here lacks too. */
export function ink2OutsideTitle(t: ReturnType<typeof useTranslations<'reports'>>, sendsReturn: boolean): string {
  return sendsReturn ? t('ink2_outside_title_send') : t('ink2_outside_title')
}

/**
 * What an INK2 can need that the SRU file does not contain, each with
 * Skatteverket's sentence for when it is needed ("Så här lämnar du in och
 * fyller i inkomstdeklarationen", SKV 294). Shown in the INK2 help and on the
 * INK2 page; the declaration's warnings name the ones the books show. The
 * underlag the page sends (sendsReturn) holds what the file does, so it lacks
 * the same.
 */
export function Ink2OutsideFileNotice({ sendsReturn = false, titled = true }: { sendsReturn?: boolean; titled?: boolean }) {
  const t = useTranslations('reports')
  return (
    <div className="space-y-1">
      {titled && <p className="font-medium text-foreground">{ink2OutsideTitle(t, sendsReturn)}</p>}
      <p>{t('ink2_outside_intro')}</p>
      <ul className="list-disc space-y-1 pl-4">
        {INK2_OUTSIDE_FILE_ITEMS.map((item) => (
          <li key={item}>{t(`ink2_outside_${item}`)}</li>
        ))}
      </ul>
      <p>{sendsReturn ? t('ink2_outside_outro_send') : t('ink2_outside_outro')}</p>
    </div>
  )
}
