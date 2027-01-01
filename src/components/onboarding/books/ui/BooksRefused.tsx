'use client'

import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { sieErrorRemedy } from '@/lib/providers/sie-fetch-remedy'
import { providerBooksRefusedMessage, type ProviderPreview } from '../lib/provider'

/**
 * The provider handed over no books: why, the SIE file as the way round, and
 * the one thing that can change the answer. A refused permission is changed
 * by logging in as another user, so that cause gets the login its sentence
 * talks about; asking again on the same connection gets the same refusal.
 */
export function BooksRefused({ preview, provider, onSie, onReconnect, onRetry }: {
  preview: Pick<ProviderPreview, 'sieError'>
  provider: string
  onSie: () => void
  onReconnect: () => void
  onRetry: () => void
}) {
  const t = useTranslations('books')
  const tx = useTranslations('extensions')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const reconnects = preview.sieError ? sieErrorRemedy(preview.sieError).action === 'reconnect' : false
  return (
    <>
      <p className="jny-attn" role="status">{providerBooksRefusedMessage(preview, { t: tx, locale, provider })}</p>
      <div className="jny-qactions">
        <Button size="lg" onClick={onSie}>{t('provider_sie_instead')}</Button>
        {reconnects ? (
          <Button variant="ghost" className="text-muted-foreground" onClick={onReconnect}>
            {tx('ext_arcim_sie_error_reconnect_action', { provider })}
          </Button>
        ) : (
          <Button variant="ghost" className="text-muted-foreground" onClick={onRetry}>
            {t('provider_retry')}
          </Button>
        )}
      </div>
    </>
  )
}
