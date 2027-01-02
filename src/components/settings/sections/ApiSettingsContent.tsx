'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { ChevronDownIcon } from '@/components/icons'
import { ApiKeysPanel } from '@/components/settings/ApiKeysPanel'
import { NewApiKeyDialog } from '@/components/settings/NewApiKeyDialog'
import { McpConnectionsPanel } from '@/components/settings/McpConnectionsPanel'
import { OAuthClientsPanel } from '@/components/settings/OAuthClientsPanel'
import { SettingsGroup, SettingsReveal, SettingsSectionHeader } from '@/components/settings/SettingsRows'
import { useApiKeys } from '@/components/settings/useApiKeys'
import { useByraSettingsScope } from '@/components/settings/useSettingsNavItems'
import { cn } from '@/lib/utils'

/**
 * Settings → API & MCP. What is connected comes first (or, with nothing
 * connected, how to connect Claude); the developer tools (API keys, OAuth
 * redirect registrations) sit at the bottom, because most people never need
 * them. Opened from the byrå cockpit (?ctx=byra) the list is the person's own
 * connections across every client, not the open company's.
 */
export function ApiSettingsContent() {
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const t = useTranslations('settings_api_keys')
  const byraScope = useByraSettingsScope()
  const { keys, companies, isLoading, loadFailed, refetch, revoke } = useApiKeys({ mine: byraScope })
  const [rotatedKey, setRotatedKey] = useState('')
  const [showOAuthClients, setShowOAuthClients] = useState(false)

  return (
    <div>
      <SettingsSectionHeader title={tNav('api')} intro={tIntro('api')} />
      <McpConnectionsPanel
        keys={keys}
        companies={companies}
        isLoading={isLoading}
        loadFailed={loadFailed}
        onRetry={refetch}
        onRevoke={revoke}
        onKeysChanged={refetch}
        onKeyRotated={(secret) => {
          setRotatedKey(secret)
          void refetch()
        }}
      />

      <NewApiKeyDialog value={rotatedKey} onClose={() => setRotatedKey('')} />

      {/* After the connections: how long they are is not known until they are
          read, so what stands under them is shown then. */}
      <SettingsGroup label={t('developer_title')} className={isLoading ? 'invisible' : undefined}>
        <ApiKeysPanel keyCount={keys.length} companies={companies} onCreated={refetch} />
        <button
          type="button"
          aria-expanded={showOAuthClients}
          onClick={() => setShowOAuthClients(!showOAuthClients)}
          className="flex w-full items-center gap-2 border-b-hairline px-1 py-3 text-left text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
        >
          <ChevronDownIcon
            className={cn('h-3.5 w-3.5 transition-transform duration-150', !showOAuthClients && '-rotate-90')}
          />
          {t('oauth_clients_toggle')}
        </button>
        <SettingsReveal open={showOAuthClients} indent={false}>
          <OAuthClientsPanel className="pt-4 first:pt-4" />
        </SettingsReveal>
      </SettingsGroup>
    </div>
  )
}
