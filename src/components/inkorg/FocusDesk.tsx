'use client'

import { useRef, useState, type DragEvent, type HTMLAttributes, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { ArrowUpTrayIcon, CheckIcon } from '@/components/icons'
import { INBOX_UPLOAD_ACCEPT } from '@/lib/documents/upload-types'
import { dragCarriesFiles } from '@/lib/inkorg/missing'
import { cn } from '@/lib/utils'

/**
 * The size of the thing itself on the desk: a sheet of paper whose width
 * follows its height (A4), as tall as the window allows from a laptop up.
 */
export const FOCUS_SHEET_CLASS = 'aspect-[210/297] lg:h-[calc(100vh-12rem)] lg:w-auto lg:max-w-[40rem]'

/** A place to drop a file in the sheet's place: a short box on a phone, the sheet's size from a laptop up. */
export const FOCUS_DROP_SHEET_CLASS = 'lg:aspect-[210/297] lg:h-[calc(100vh-12rem)] lg:w-auto lg:max-w-[40rem]'

/**
 * One thing in focus, laid out like a desk (Inkommande's focus view, and the
 * decision inbox's): the thing itself as a sheet on the left (the document,
 * or what stands in for it), the answers on the right from a laptop up. On a
 * phone the answers come first and the sheet under them. `finishing` lays
 * "Klart" over it while it leaves.
 */
export function FocusDesk({
  sheet,
  children,
  finishing = false,
  className,
  ...props
}: {
  /** The thing itself; null where the head over the answers already says all it would (a skattekonto event). */
  sheet: ReactNode | null
  children: ReactNode
  finishing?: boolean
} & HTMLAttributes<HTMLDivElement>) {
  const t = useTranslations('inkorg')
  return (
    <div className={cn('relative', className)} {...props}>
      {/* The sheet takes its width from its height (A4), so the document fills it; the answers take the rest. */}
      {sheet === null ? (
        <div className="@container min-w-0 space-y-6 lg:max-w-[36rem]">{children}</div>
      ) : (
        <div className="flex flex-col gap-8 lg:grid lg:grid-cols-[auto_minmax(0,1fr)] lg:items-start lg:gap-10">
          <div className="order-2 space-y-3 lg:order-1">{sheet}</div>
          <div className="@container order-1 min-w-0 space-y-6 lg:order-2 lg:max-w-[36rem]">{children}</div>
        </div>
      )}
      {finishing && (
        <div className="absolute inset-0 flex items-start justify-center bg-background/70 pt-12 animate-fade-in" aria-live="polite">
          <span className="flex items-center gap-2 rounded-md border border-border bg-background px-4 py-2 text-[13px] font-medium">
            <CheckIcon aria-hidden="true" className="h-4 w-4" />
            {t('done')}
          </span>
        </div>
      )}
    </div>
  )
}

export interface UnderlagDrop {
  /** Spread on the stage: a file dropped anywhere on it is taken. */
  dropHandlers: Pick<HTMLAttributes<HTMLDivElement>, 'onDragOver' | 'onDragLeave' | 'onDrop'>
  /** Opens the file picker (the camera or the files on a phone). */
  chooseFile: () => void
  dragging: boolean
  /** The hidden file input the picker opens; render it once inside the stage. */
  input: ReactNode
}

/**
 * Taking a file for something that has no underlag yet: a drop anywhere on
 * the stage, or the picker. `onFiles` gets the files; nothing is taken while
 * `busy` or for a read-only member.
 */
export function useUnderlagDrop({ busy, canWrite, onFiles }: { busy: boolean; canWrite: boolean; onFiles: (files: File[]) => void }): UnderlagDrop {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [dragging, setDragging] = useState(false)
  return {
    dragging,
    chooseFile: () => inputRef.current?.click(),
    dropHandlers: {
      onDragOver: (e: DragEvent) => {
        if (!dragCarriesFiles(e.dataTransfer?.types)) return
        e.preventDefault()
        if (!dragging) setDragging(true)
      },
      onDragLeave: (e: DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
      },
      onDrop: (e: DragEvent) => {
        if (!dragCarriesFiles(e.dataTransfer?.types)) return
        e.preventDefault()
        // The page takes a drop that misses the stage; this one is the stage's alone.
        e.stopPropagation()
        setDragging(false)
        const files = Array.from(e.dataTransfer.files ?? [])
        if (files.length > 0 && !busy && canWrite) onFiles(files)
      },
    },
    input: (
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={INBOX_UPLOAD_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          if (files.length > 0) onFiles(files)
          e.target.value = ''
        }}
      />
    ),
  }
}

/**
 * Where the underlag goes, in the sheet's place: one press opens the picker,
 * a file dropped on the stage lands here. `caption` says what it is for (the
 * amount and the day).
 */
export function UnderlagDropSheet({
  drop,
  busy,
  canWrite,
  caption,
  className,
}: {
  drop: UnderlagDrop
  busy: boolean
  canWrite: boolean
  caption: ReactNode
  className?: string
}) {
  const t = useTranslations('inkorg')
  const tCommon = useTranslations('common')
  return (
    <button
      type="button"
      onClick={drop.chooseFile}
      disabled={busy || !canWrite}
      title={canWrite ? undefined : tCommon('viewer_disabled_tooltip')}
      className={cn(
        'flex h-48 w-full flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border px-6 text-center text-[13px] text-muted-foreground transition-colors duration-150',
        'hover:bg-secondary/60 hover:text-foreground active:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
        drop.dragging && 'border-foreground bg-secondary/60 text-foreground',
        className,
      )}
    >
      <ArrowUpTrayIcon aria-hidden="true" className="h-6 w-6" />
      {busy ? (
        <span>{t('uploading')}</span>
      ) : drop.dragging ? (
        <span>{t('drop_area_release')}</span>
      ) : (
        <>
          <span className="pointer-coarse:hidden">{t('drop_area')}</span>
          <span className="hidden pointer-coarse:inline">{t('drop_area_phone')}</span>
        </>
      )}
      <span data-ph-mask="" className="tabular-nums text-xs">
        {caption}
      </span>
    </button>
  )
}
