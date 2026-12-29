'use client'

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { ArrowTopRightOnSquareIcon, XMarkIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { HEM_PAGES_MAX, type HemPage } from '@/lib/hem/pages'
import { AI_CLIENTS } from '@/lib/onboarding/ai-clients'

const CLAUDE_LOGO = AI_CLIENTS.find((client) => client.id === 'claude')!.logo

/** The foot of Hem as an overview: the pages the person's own Claude built, each opening there, and the way to one more. */
export function HemPages({ pages, onRemove, onBuild, onLink, customize, failure }: {
  pages: HemPage[]
  onRemove: (url: string) => void
  onBuild: () => void
  /** Links a page that is already built. */
  onLink: () => void
  /** Anpassa, where the top bar has no room for it. */
  customize: ReactNode
  /** Why the last change to the list was not stored. */
  failure: string | null
}) {
  const t = useTranslations('hem_overview')
  return (
    <section className="border-t-hairline pt-6">
      {pages.length > 0 && (
        <>
          <h3 className="text-xs font-medium text-muted-foreground">{t('pages_title')}</h3>
          <ul className="-mx-2 mb-4 mt-1" data-ph-mask="">
            {pages.map((page) => (
              <li key={page.url} className="group relative flex min-h-11 items-center gap-3 border-b-hairline px-2 text-[13px] transition-colors duration-150 hover:bg-secondary/35">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={CLAUDE_LOGO} alt="" className="h-4 w-4 shrink-0 rounded-full" />
                <span className="min-w-0 flex-1 truncate">
                  <a
                    href={page.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-strong after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring/70"
                  >
                    {page.title}
                  </a>
                  <span className="text-muted-foreground"> · {t('page_opens')}</span>
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('page_remove', { title: page.title })}
                  title={t('page_remove', { title: page.title })}
                  onClick={() => onRemove(page.url)}
                  className="relative z-10 shrink-0 text-muted-foreground opacity-0 transition-opacity duration-150 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                >
                  <XMarkIcon className="h-4 w-4" aria-hidden />
                </Button>
                <ArrowTopRightOnSquareIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {pages.length < HEM_PAGES_MAX && (
          <>
            <Button variant="outline" size="toolbar" onClick={onBuild} aria-haspopup="dialog">{t('build')}</Button>
            <Button variant="ghost" size="toolbar" onClick={onLink} aria-haspopup="dialog">{t('page_link')}</Button>
          </>
        )}
        {customize}
      </div>
      <RowFailure className="mt-2">{failure}</RowFailure>
    </section>
  )
}
