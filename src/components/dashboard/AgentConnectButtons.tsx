'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { OtherClientDialog } from '@/components/onboarding/OtherClientDialog'
import { Button } from '@/components/ui/button'
import { AI_CLIENTS } from '@/lib/onboarding/ai-clients'
import { cn } from '@/lib/utils'
import { useAiConnect } from './AgentConnectMenu'
import { AiClientLogo } from './AiClientLogo'
import { useRefreshWhile } from './use-refresh-while'

/**
 * AgentConnectMenu's choices as buttons on the page, each AI by its logo, where
 * connecting one is what the page asks (Hem's first block without an AI). The
 * sign-in happens in another tab: once one was begun the page reads itself
 * again, and goes on with the AI that was connected.
 */
export function AgentConnectButtons({ label, labelHidden = false, className }: {
  /** What the buttons are for, over them. */
  label: string
  /** The page says it already: the label is only read out. */
  labelHidden?: boolean
  className?: string
}) {
  const t = useTranslations('dashboard')
  const { connect, dialog } = useAiConnect()
  const [begun, setBegun] = useState(false)
  const [otherOpen, setOtherOpen] = useState(false)
  useRefreshWhile(begun)

  return (
    <div role="group" aria-label={label} className={cn('flex flex-col items-center gap-2.5', className)}>
      {dialog}
      <OtherClientDialog open={otherOpen} onClose={() => setOtherOpen(false)} />
      {!labelHidden && <span className="text-xs text-muted-foreground" aria-hidden>{label}</span>}
      <div className="flex flex-wrap items-center justify-center gap-2">
        {AI_CLIENTS.map((c) => (
          <Button
            key={c.id}
            type="button"
            variant="outline"
            size="toolbar"
            aria-label={t('first_thing_connect_client', { client: c.name })}
            onClick={() => {
              setBegun(true)
              connect(c.id)
            }}
          >
            <AiClientLogo client={c} className="h-4 w-4" />
            {c.name}
          </Button>
        ))}
        <Button
          type="button"
          variant="outline"
          size="toolbar"
          onClick={() => {
            setBegun(true)
            setOtherOpen(true)
          }}
        >
          <AiClientLogo client={null} className="h-4 w-4" />
          {t('first_thing_connect_other_ai')}
        </Button>
      </div>
    </div>
  )
}
