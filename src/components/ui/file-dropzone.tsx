'use client'

import { useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { RowFailure } from '@/components/ui/row-failure'
import { cn } from '@/lib/utils'

interface FileDropzoneProps {
  /**
   * The dropped or picked file. The caller decides whether it is one it takes.
   * Of several dropped at once it gets none, and the zone says that it takes
   * one: to pick the first for the person would lose the rest without a word.
   */
  onFile: (file: File) => void
  /**
   * Every dropped or picked file, for a step that takes several at once: the
   * picker then allows more than one, and onFile is not called.
   */
  onFiles?: (files: File[]) => void
  /**
   * The picker's accept attribute. Leave it out where Safari would grey out
   * valid files: it maps extensions to system types, and .sie/.se/.si have none.
   */
  accept?: string
  /**
   * The file name endings the step takes, '.csv' and so on, and '' for a file
   * without one. The picker offers them, and a file with any other is not
   * handed on: the zone says which it takes. A drop never had the picker's
   * filter, and the picker's can be switched off.
   */
  extensions?: readonly string[]
  disabled?: boolean
  /** The zone's accessible name, e.g. "Välj SIE-fil". */
  label: string
  /** Tints the zone as refused while an error stands under it. */
  invalid?: boolean
  className?: string
  children: ReactNode
}

/** The ending of a file's name with its dot, in lower case, or '' for a name without one. */
function extensionOf({ name }: File): string {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot).toLowerCase()
}

/**
 * The drop zone of an import step: drop a file on it, or click it, or focus
 * it and press Enter or Space, to pick one. The five import steps each wrote
 * this themselves and had drifted: two put the picker behind a label that a
 * keyboard could not reach, three opened it through a page-global element id,
 * and every one dropped the drag tint whenever the pointer crossed a child.
 */
export function FileDropzone({ onFile, onFiles, extensions, accept = extensions?.filter(Boolean).join(','), disabled = false, label, invalid = false, className, children }: FileDropzoneProps) {
  const t = useTranslations('common')
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  // Why the last drop or pick was not taken: too many files, or one of another type.
  const [refusal, setRefusal] = useState<string | null>(null)
  const open = () => {
    if (!disabled) inputRef.current?.click()
  }
  const take = (list: FileList | null | undefined) => {
    const files = Array.from(list ?? [])
    if (files.length === 0) return
    const refused = !onFiles && files.length > 1
      ? t('one_file_at_a_time')
      : extensions && files.some((file) => !extensions.includes(extensionOf(file)))
        ? t('file_type_not_taken', { extensions: extensions.filter(Boolean).join(', ') })
        : null
    setRefusal(refused)
    if (refused) return
    if (onFiles) onFiles(files)
    else onFile(files[0])
  }

  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-disabled={disabled || undefined}
      className={cn(
        // Stil v3: a single object on the panel, so a thin dashed outline in
        // the ink, the wash while a file hovers over it.
        'rounded-lg border border-dashed transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-offset-2',
        dragging
          ? 'border-foreground/40 bg-secondary/60'
          : invalid || refusal
            ? 'bg-destructive/8'
            : 'border-foreground/20 hover:border-foreground/35 hover:bg-secondary/35',
        disabled ? 'pointer-events-none opacity-60' : 'cursor-pointer',
        className,
      )}
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          open()
        }
      }}
      onDragOver={(e) => {
        e.preventDefault()
        if (!disabled) setDragging(true)
      }}
      onDragLeave={(e) => {
        // Moving onto a child fires a leave on the zone; only leaving the
        // zone itself ends the drag.
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
        setDragging(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        if (!disabled) take(e.dataTransfer.files)
      }}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple={Boolean(onFiles)}
        className="hidden"
        tabIndex={-1}
        disabled={disabled}
        // The programmatic click bubbles; without this it would reach the
        // zone's own onClick and ask for the picker a second time.
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => {
          const files = e.target.files
          take(files)
          // Cleared so picking the same file again (after a refusal) fires.
          e.target.value = ''
        }}
      />
      {children}
      {refusal && <RowFailure className="mt-2 text-center">{refusal}</RowFailure>}
    </div>
  )
}
