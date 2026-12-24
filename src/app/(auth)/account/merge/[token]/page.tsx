'use client'

import { useEffect } from 'react'
import { useParams } from 'next/navigation'
import { ACCOUNT_MERGE_PAGE, ACCOUNT_MERGE_TOKEN_STORAGE_KEY } from '@/lib/auth/account-merge-link'

/**
 * The link mailed to the login someone asked to merge (POST
 * /api/account/merge). It keeps the token for this tab and goes on to
 * /account/merge, which carries none: the token leaves the address bar and
 * the history at once, and a sign-in or second step on the way returns to a
 * URL without it. The middleware lets this page through unbounced for that
 * reason; /account/merge requires a session like every page.
 */
export default function AccountMergeLinkPage() {
  const params = useParams<{ token: string }>()
  const token = params?.token

  useEffect(() => {
    if (token) {
      try {
        window.sessionStorage.setItem(ACCOUNT_MERGE_TOKEN_STORAGE_KEY, token)
      } catch {
        // Storage refused (a locked-down browser): the merge page then says
        // the link is missing and how to open it again.
      }
    }
    window.location.replace(ACCOUNT_MERGE_PAGE)
  }, [token])

  return null
}
