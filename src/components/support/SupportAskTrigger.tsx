'use client'

import { useEffect, useRef } from 'react'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useFabHidden } from '@/components/agent/use-fab-hidden'
import { QuestionMarkCircleIcon, XMarkIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { AGENT_FAB_PROPS, FAB_ABOVE_BOTTOM_BAR_CLASS } from '@/components/ui/fab-clearance'

/**
 * The floating button that opens the support panel (SupportDock.tsx), for
 * everyone in a company without the built-in assistant
 * (ASSISTANT_CHAT_ENABLED, lib/env/assistant-chat-switch.ts): the corner
 * where that assistant's button sat is where a question is asked now.
 *
 * It is drawn as another thing than the button it follows (AgentTrigger: the
 * dark pill with the assistant's own name and face): a light bar, a question
 * mark and the word support. What it opens reads and explains and does
 * nothing in the books, and it should not look like the assistant that did.
 *
 * Desktop only, like the button it follows. Its own choice to hide: a person
 * who hid the assistant's button said nothing about this one. The X hides
 * it, with an undo, and Inställningar > Ditt konto brings it back
 * (components/settings/FabVisibilityRow.tsx). Not while the panel is
 * open (the panel sits where the button is), not on /chat, where the page
 * itself offers the question, nor on the verifikation editor, which is kept
 * clear of floating buttons.
 *
 * While the panel is minimized none of that holds: the button is the panel,
 * folded, and the only way back into its conversation, so it shows wherever
 * the panel could, for everyone, and without the X that would hide it.
 */
export function SupportAskTrigger({
  hidden = false,
  open,
  minimized = false,
  onOpen,
}: {
  hidden?: boolean
  /** The panel is open and drawn. */
  open: boolean
  /** The panel is open but folded into this button (lib/support/dock.ts). */
  minimized?: boolean
  onOpen: () => void
}) {
  const t = useTranslations('support_link')
  const pathname = usePathname()
  const { effectiveHidden, hideFab } = useFabHidden(
    hidden,
    { title: t('ask_fab_hidden_title'), description: t('ask_fab_hidden_description') },
    'support',
  )

  // Folding moves the focus here: the minimize button that had it is gone
  // with the panel, and a keyboard user would land on the top of the page.
  const restoreRef = useRef<HTMLButtonElement>(null)
  const wasMinimizedRef = useRef(minimized)
  useEffect(() => {
    if (minimized && !wasMinimizedRef.current) restoreRef.current?.focus()
    wasMinimizedRef.current = minimized
  }, [minimized])

  const segments = pathname?.split('/').filter(Boolean) ?? []
  const onEditor = segments[0] === 'bookkeeping' && Boolean(segments[1]) && segments[1] !== 'year-end' && segments[1] !== 'new'
  if (open) return null
  if (!minimized && (effectiveHidden || pathname?.startsWith('/chat') || onEditor)) return null

  return (
    <div
      {...AGENT_FAB_PROPS}
      className={`fixed bottom-4 right-4 z-[45] hidden items-center gap-0.5 rounded-pop bg-popover p-1 shadow-float md:flex ${FAB_ABOVE_BOTTOM_BAR_CLASS}`}
    >
      <Button
        ref={restoreRef}
        type="button"
        variant="ghost"
        size="toolbar"
        onClick={onOpen}
        data-attr={minimized ? 'support-panel-restore' : undefined}
      >
        <QuestionMarkCircleIcon className="h-4 w-4" />
        {t('ask_fab')}
      </Button>
      {!minimized && (
        <Button
          type="button"
          variant="ghost"
          size="icon-toolbar"
          className="text-muted-foreground"
          aria-label={t('ask_fab_hide')}
          title={t('ask_fab_hide')}
          onClick={() => void hideFab()}
        >
          <XMarkIcon className="h-4 w-4" />
        </Button>
      )}
    </div>
  )
}
