import { getTranslations } from 'next-intl/server'
import { StandaloneMessage } from './StandalonePage'

/**
 * The page of a public link that could not be read just now
 * (lib/auth/credential-unread.ts). The link may work, so the page asks for a
 * reload and never says that the link is used up or that a new one is needed.
 */
export async function StandaloneLinkUnread() {
  const t = await getTranslations('link_unread')
  return <StandaloneMessage title={t('title')} body={t('body')} />
}
