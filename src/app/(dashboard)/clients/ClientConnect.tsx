'use client'

import { useLocale, useTranslations } from 'next-intl'
import { BuildingLibraryIcon } from '@/components/icons'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import type { ClientConnectCell } from '@/lib/clients/connect-link/overview'
import { shortDate } from '@/lib/byra/tasks/format'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { cn } from '@/lib/utils'

const CELL_BUTTON_CLASS =
  '-mx-1 flex items-center gap-2.5 whitespace-nowrap rounded-sm px-1 text-left transition-colors duration-150 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2'

type Mark = 'bank' | 'skatteverket' | 'kivra'

/** One connection's mark: full where connected, faint where missing, half while Skatteverket registers it. */
function ConnectionMark({ mark, tone, label }: { mark: Mark; tone: 'on' | 'waiting' | 'off'; label: string }) {
  const style = cn('h-4 w-4 shrink-0 rounded-sm transition-opacity', tone === 'off' && 'opacity-25 grayscale', tone === 'waiting' && 'opacity-60')
  return (
    <span title={label} aria-label={label} role="img" className="inline-flex">
      {mark === 'bank' ? (
        <span className={cn(style, 'grid place-items-center bg-secondary')}>
          <BuildingLibraryIcon className="h-3 w-3 text-foreground" aria-hidden="true" />
        </span>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={mark === 'skatteverket' ? '/logos/skatteverket_color.svg' : '/logos/kivra.png'} alt="" className={cn(style, 'object-contain')} />
      )}
    </span>
  )
}

interface ConnectCellProps {
  cell: ClientConnectCell
  disabled: boolean
  clientName: string
  onOpen: () => void
}

/**
 * The Kopplat column: the bank, Skatteverket and Kivra as three small marks,
 * and the latest client link when one is out (sent, opened). A row with
 * everything connected shows the marks alone; a row with something missing
 * says Skicka länk, always in view: it is how the rest gets connected. The
 * cell opens the send dialog.
 */
export function ConnectCell({ cell, disabled, clientName, onOpen }: ConnectCellProps) {
  const t = useTranslations('clients')
  const locale = useLocale()
  // The day alone, with its year only when it is another: the column stays narrow.
  const day = (at: string) => shortDate(todayIsoStockholm(new Date(at)), locale, todayIsoStockholm())
  const missing = !cell.bank || cell.skatteverket === 'none' || cell.kivra === 'none'
  const out = cell.link && !cell.link.finishedAt && !cell.link.expired ? cell.link : null
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={t('connect_open_aria', { client: clientName })}
      onClick={(e) => {
        e.stopPropagation()
        onOpen()
      }}
      className={CELL_BUTTON_CLASS}
    >
      <span className="flex items-center gap-1">
        <ConnectionMark mark="bank" tone={cell.bank ? 'on' : 'off'} label={t(cell.bank ? 'connect_bank_on' : 'connect_bank_off')} />
        <ConnectionMark
          mark="skatteverket"
          tone={cell.skatteverket === 'appointed' ? 'on' : cell.skatteverket === 'waiting' ? 'waiting' : 'off'}
          label={t(`connect_skatteverket_${cell.skatteverket}`)}
        />
        <ConnectionMark mark="kivra" tone={cell.kivra === 'active' ? 'on' : cell.kivra === 'waiting' ? 'waiting' : 'off'} label={t(`connect_kivra_${cell.kivra}`)} />
      </span>
      {out ? (
        <span className="text-xs text-muted-foreground">
          {out.openedAt ? t('connect_link_opened', { date: day(out.openedAt) }) : t('connect_link_sent', { date: day(out.sentAt) })}
        </span>
      ) : missing ? (
        <span className={QUIET_LINK_CLASS}>{t('connect_send')}</span>
      ) : null}
    </button>
  )
}
