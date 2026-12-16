import { redirect } from 'next/navigation'
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'

/**
 * Gmail's page moved into Vägar in, which lists every way a document comes
 * in. This route stays as a redirect so bookmarks and old links still land
 * there. The query goes along: the OAuth callback used to answer here with
 * ?mail=<code>, and Vägar in reads it.
 */
export default async function MailSettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const params = await searchParams
  const qs = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'string') qs.set(key, value)
  }
  const query = qs.toString()
  redirect(`${WAYS_IN_HREF}${query ? `?${query}` : ''}`)
}
