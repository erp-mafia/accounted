import * as React from 'react'
import { useTranslations } from 'next-intl'
import { EllipsisHorizontalIcon, LockClosedIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { PageHeaderOverflowItems } from '@/components/ui/page-header-actions'
import { cn } from '@/lib/utils'

/**
 * A page's "more" button: what is done seldom or once (Exportera, Slå ihop,
 * Arkivera, Ta bort), so the top bar shows only what the page is opened for.
 * Last in a record's bar; on a list page before its one primary (Ny ...). The rows are PageMoreItem, with a DropdownMenuSeparator
 * before one that removes something.
 */
export function PageMoreMenu({ loading, children }: { loading?: boolean; children: React.ReactNode }) {
  const t = useTranslations('common')
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-toolbar"
          className="text-muted-foreground hover:text-foreground"
          aria-label={t('more_options')}
          data-topbar-overflow-host=""
          loading={loading}
        >
          {!loading && <EllipsisHorizontalIcon className="h-4 w-4" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-72">
        {/* On a phone the bar's other actions are listed here first. */}
        <PageHeaderOverflowItems />
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface PageMoreItemProps {
  canWrite: boolean
  icon: React.ReactNode
  title?: string
  /** Why the row cannot be pressed on this page: a line under its label, since a tooltip never shows on a disabled row. */
  blocked?: string | null
  destructive?: boolean
  onSelect: () => void
  children: React.ReactNode
}

/** A row of PageMoreMenu: disabled with a lock for a viewer, like RecordAction. */
export function PageMoreItem({ canWrite, icon, title, blocked, destructive, onSelect, children }: PageMoreItemProps) {
  const reason = canWrite ? blocked : null
  return (
    <DropdownMenuItem
      disabled={!canWrite || !!reason}
      title={title}
      className={cn(
        destructive && 'text-destructive focus:text-destructive',
        // The reason is there to be read: only the action itself is dimmed.
        reason && 'items-start py-1.5 data-[disabled]:opacity-100',
      )}
      onSelect={onSelect}
    >
      {canWrite ? <span className={cn('flex', reason && 'opacity-40')}>{icon}</span> : <LockClosedIcon className="h-4 w-4" />}
      {reason ? (
        <span className="flex min-w-0 flex-col">
          <span className="opacity-40">{children}</span>
          <span className="text-xs text-muted-foreground">{reason}</span>
        </span>
      ) : (
        children
      )}
    </DropdownMenuItem>
  )
}
