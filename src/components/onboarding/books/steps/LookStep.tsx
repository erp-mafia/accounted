'use client'

import type { CSSProperties } from 'react'
import { useTranslations } from 'next-intl'
import { ChevronRightIcon } from '@/components/icons'
import { InkText } from '@/components/onboarding/journey/ink'
import { PaletteChoices } from '@/components/theme/PaletteChoices'
import { PalettePreview } from '@/components/theme/PalettePreview'
import { ThemeModeChoice } from '@/components/theme/ThemeModeChoice'
import { Button } from '@/components/ui/button'
import { useCompany } from '@/contexts/CompanyContext'
import { cn } from '@/lib/utils'
import type { BooksCtx } from '../context'

/**
 * Ditt utseende: the app's colours and light or dark, chosen with the app
 * drawn beside the choices. Every pick applies at once, as in Settings
 * (where all of it can be changed later), so Continue only moves on; nothing
 * here is required, and Neutral in light stays when nothing is touched.
 */
export function LookStep({ ctx }: { ctx: BooksCtx }) {
  const t = useTranslations('look')
  const tBooks = useTranslations('books')
  const { company } = useCompany()
  // The rows come in one after another (books.css, .lk-enter).
  const enter = (i: number, className?: string) => ({ className: cn('lk-enter', className), style: { '--i': i } as CSSProperties })

  return (
    <div className="jny-qstep lk-step">
      <div className="lk-head">
        <h1 className="jny-qtitle">
          <InkText text={t('title')} />
        </h1>
      </div>
      <div className="lk-fig">
        <PalettePreview companyName={company?.name} />
      </div>
      <div className="lk-form">
        <div {...enter(0, 'lk-lbl')}>{t('colours')}</div>
        <div {...enter(1)}>
          <PaletteChoices aria-label={t('colours')} companyName={company?.name} />
        </div>
        <div {...enter(2, 'lk-lbl is-gap')}>{t('brightness')}</div>
        <div {...enter(3)}>
          <ThemeModeChoice aria-label={t('brightness')} systemHint={t('system_hint')} />
        </div>
        <div {...enter(4)}>
          <Button size="lg" className="lk-go" onClick={() => ctx.dispatch({ type: 'TO_DONE' })}>
            {tBooks('to_done')}
            <ChevronRightIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  )
}
