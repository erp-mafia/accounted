'use client'

import { useTranslations } from 'next-intl'
import { MagnifyingGlassIcon, XMarkIcon } from '@/components/icons'
import { cn } from '@/lib/utils'
import { FIELD_CLASS } from '@/components/ui/field-classes'

/**
 * The two fields both conversation lists show (the /chat sidebar and the
 * panel's list, see use-conversation-list.ts): the search box with its clear
 * button, and the inline rename input that saves on Enter or blur and gives
 * up on Escape.
 */
export function ConversationSearch({ query, onQueryChange }: { query: string; onQueryChange: (query: string) => void }) {
  const t = useTranslations('agent_chat')
  return (
    <div className="relative">
      <MagnifyingGlassIcon className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
      <input
        type="text"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder={t('search_conversations')}
        className={cn(FIELD_CLASS, 'h-8 pl-8 pr-7 pointer-coarse:h-10')}
      />
      {query.length > 0 && (
        <button
          type="button"
          onClick={() => onQueryChange('')}
          aria-label={t('clear_search')}
          className="absolute right-1 top-1/2 -translate-y-1/2 inline-flex h-8 w-8 items-center justify-center rounded-sm text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
        >
          <XMarkIcon className="h-3 w-3" />
        </button>
      )}
    </div>
  )
}

export function ConversationRenameInput({
  value,
  onValueChange,
  onCommit,
  onCancel,
}: {
  value: string
  onValueChange: (value: string) => void
  onCommit: () => void
  onCancel: () => void
}) {
  const t = useTranslations('agent_chat')
  return (
    <div className="px-4 py-2">
      <input
        autoFocus
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
        onBlur={onCommit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            ;(e.target as HTMLInputElement).blur()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          }
        }}
        placeholder={t('rename_placeholder')}
        maxLength={200}
        aria-label={t('rename_aria')}
        className={cn(FIELD_CLASS, 'h-7 px-2')}
      />
    </div>
  )
}
