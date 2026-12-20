'use client'

import { useCallback, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { CpuChipIcon } from '@/components/icons'
import { AiConnectorDialog } from '@/components/onboarding/AiConnectorDialog'
import { OtherClientDialog } from '@/components/onboarding/OtherClientDialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useBranding } from '@/lib/branding/brand-context'
import { AI_CLIENTS, aiConnectAction, openAiConnector, type AiClient } from '@/lib/onboarding/ai-clients'

/**
 * Connecting one AI client: its connector page opens, or, for a client that
 * needs the server address pasted, the dialog that hands it over. One way for
 * every surface that offers it (this menu, the AI tiles on Källor); render
 * `dialog` once beside the button.
 */
export function useAiConnect(): { connect: (client: AiClient) => void; dialog: ReactNode } {
  const { appName } = useBranding()
  const [connectAction, setConnectAction] = useState<ReturnType<typeof aiConnectAction> | null>(null)
  const connect = useCallback(
    (client: AiClient) => {
      const action = aiConnectAction(client, { origin: window.location.origin, appName })
      if (action.copy) setConnectAction(action)
      else openAiConnector(action.open)
    },
    [appName],
  )
  return { connect, dialog: <AiConnectorDialog action={connectAction} onClose={() => setConnectAction(null)} /> }
}

/**
 * Connecting an AI from Hem: the menu of clients behind the button it is
 * given, and the dialogs two of them need. Drawn by whichever asks: the
 * Kopplingar chip, or the next step while bank rows wait (never both).
 */
export function AgentConnectMenu({ children }: { children: ReactNode }) {
  const tKeys = useTranslations('settings_api_keys')
  const { connect, dialog } = useAiConnect()
  const [otherOpen, setOtherOpen] = useState(false)

  return (
    <>
      {dialog}
      <OtherClientDialog open={otherOpen} onClose={() => setOtherOpen(false)} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {AI_CLIENTS.map((c) => (
            <DropdownMenuItem key={c.id} onSelect={() => connect(c.id)}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={c.logo} alt="" className="mr-2 h-4 w-4" />
              {c.name}
            </DropdownMenuItem>
          ))}
          <DropdownMenuItem onSelect={() => setOtherOpen(true)}>
            <CpuChipIcon className="mr-2 h-4 w-4 text-muted-foreground" aria-hidden />
            {tKeys('target_other')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}
