'use client'

import { useTranslations } from 'next-intl'
import { ChevronDownIcon, ChevronUpIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverHeader } from '@/components/ui/slide-over'
import { Switch } from '@/components/ui/switch'
import { defaultHemBlocks, moveHemBlock, toggleHemBlock, type HemBlockChoice } from '@/lib/hem/blocks'
import { cn } from '@/lib/utils'

/** Anpassa Hem: which blocks are shown and in what order. Every press shows behind the drawer at once and is stored; there is nothing to save. */
export function HemCustomize({ choice, failure, onChange, onClose, onBuild }: {
  choice: HemBlockChoice
  /** Why the last change was not stored; the switches stand as they were before it. */
  failure: string | null
  onChange: (choice: HemBlockChoice) => void
  onClose: () => void
  onBuild: () => void
}) {
  const t = useTranslations('hem_overview')
  return (
    <SlideOver open onOpenChange={(open) => { if (!open) onClose() }}>
      <SlideOverContent className="w-[360px]" aria-describedby={undefined}>
        <SlideOverHeader title={t('customize_title')} />
        <SlideOverBody className="px-3 py-2">
          <ul>
            {choice.order.map((id, index) => {
              const name = t(`block_${id}`)
              const on = choice.on.includes(id)
              return (
                <li key={id} className="flex min-h-11 items-center gap-1 border-b-hairline pr-2 text-[13px]">
                  <Button variant="ghost" size="icon" disabled={index === 0} aria-label={t('move_up', { name })} onClick={() => onChange(moveHemBlock(choice, id, -1))}>
                    <ChevronUpIcon className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                  <Button variant="ghost" size="icon" disabled={index === choice.order.length - 1} aria-label={t('move_down', { name })} onClick={() => onChange(moveHemBlock(choice, id, 1))}>
                    <ChevronDownIcon className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                  <span className={cn('min-w-0 flex-1 truncate pl-1', on ? 'text-strong' : 'text-muted-foreground')}>{name}</span>
                  <Switch checked={on} aria-label={name} onCheckedChange={() => onChange(toggleHemBlock(choice, id))} />
                </li>
              )
            })}
          </ul>
          <RowFailure className="mt-3 px-2">{failure}</RowFailure>
          <div className="mt-3 flex items-center gap-2">
            <Button variant="ghost" onClick={() => onChange(defaultHemBlocks())}>{t('reset')}</Button>
            <Button variant="outline" onClick={onBuild} aria-haspopup="dialog">{t('build')}</Button>
          </div>
        </SlideOverBody>
      </SlideOverContent>
    </SlideOver>
  )
}
