import { useTranslations } from 'next-intl'
import { Ink2OutsideFileNotice } from './Ink2OutsideFileNotice'

/**
 * The INK2 page's "?" (UI-migration convention 7): what the declaration is
 * and how it is filed: with its SRU files, and from the page itself where the
 * company can send it to Skatteverket (sendsReturn). The help is chrome and follows the user's
 * language; the form's own field codes and labels stay Swedish.
 * A module of its own so the report shell can render
 * it without pulling in the lazily loaded INK2DeclarationView.
 *
 * The upload is an utkast: Skatteverket counts the declaration as filed only
 * once it is signed on Mina sidor ("Utkast till INK2 som sedan måste
 * signeras på Mina Sidor", Nyheter från beskattningsperiod 2026P4; "En
 * inkomstdeklaration ska vara underskriven för att räknas som inlämnad",
 * Teknisk information om filöverföring), so signing is a step of its own.
 */
/** Skatteverket's filöverföring, where the SRU files are uploaded. */
export const SKV_FILE_TRANSFER_URL = 'https://www1.skatteverket.se/fv/fv_web/start.do'

export function Ink2FilingHelp({ sendsReturn = false }: { sendsReturn?: boolean }) {
  const t = useTranslations('reports')
  return (
    <div className="space-y-2">
      <p>{t('ink2_help_intro')}</p>
      {sendsReturn && <p>{t('ink2_help_send')}</p>}
      <ol className="list-decimal space-y-1 pl-4">
        <li>{t('ink2_help_download')}</li>
        <li>
          {t.rich('ink2_help_upload', {
            link: (chunks) => (
              <a
                href={SKV_FILE_TRANSFER_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-[3px] text-foreground"
              >
                {chunks}
              </a>
            ),
          })}
        </li>
        <li>{t('ink2_help_sign')}</li>
      </ol>
      <p>{t('ink2_help_complete')}</p>
      <Ink2OutsideFileNotice sendsReturn={sendsReturn} />
    </div>
  )
}
