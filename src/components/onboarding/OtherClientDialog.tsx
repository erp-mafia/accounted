'use client'

import dynamic from 'next/dynamic'
import { useTranslations } from 'next-intl'

// Settings' dialog is the one place that says how each client connects. It is
// loaded on the first open, so Hem and the books act do not carry it (and the
// Settings rows it uses) in their first load.
const ConnectClientDialog = dynamic(() => import('@/components/settings/ConnectClientDialog').then((m) => m.ConnectClientDialog))

/**
 * "Annan klient" outside Settings: the same steps and server address as the
 * Settings tile (any MCP client over HTTP, OAuth or an API key), for someone
 * with an agent of their own who would otherwise read the three logos as the
 * only choices. Rendered only while open, so window is always there.
 */
export function OtherClientDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useTranslations('settings_api_keys')
  if (!open) return null
  return (
    <ConnectClientDialog
      target="other"
      origin={window.location.origin}
      description={t('connect_other_description')}
      onClose={onClose}
    />
  )
}
