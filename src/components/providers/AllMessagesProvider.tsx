import type { ReactNode } from 'react'
import { getLocale } from 'next-intl/server'
import { DEFAULT_LOCALE, isLocale } from '@/i18n/config'
import { MessageCatalog } from './MessageCatalog'

/**
 * Gives every client component below it the full message catalog. The root
 * layout ships only ROOT_CLIENT_NAMESPACES (src/i18n/root-client-namespaces.ts)
 * so public and auth pages do not inline 1.6 MB of translations; the layouts
 * whose pages read the rest (dashboard, onboarding, companies) render this
 * around their whole tree.
 *
 * Only the language is handed to the browser here. Messages passed to a
 * client provider as a prop are written into the page: the whole catalog was
 * 94 % of every dashboard document, and went out again with every
 * router.refresh(). MessageCatalog loads it as a script file instead, which
 * the browser keeps until a text in it changes.
 *
 * scripts/checks/root-client-translations.mjs treats any layout importing this
 * component as covering its directory, so only route files outside these
 * subtrees have to fit the root list.
 */
export async function AllMessagesProvider({ children }: { children: ReactNode }) {
  const locale = await getLocale()
  return <MessageCatalog locale={isLocale(locale) ? locale : DEFAULT_LOCALE}>{children}</MessageCatalog>
}
