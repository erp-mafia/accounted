'use client'

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { Input } from '@/components/ui/input'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { normalizePortalUrl } from '@/lib/receipt-hunt/company-portals'
import { cn } from '@/lib/utils'

/**
 * The one field a supplier portal takes: the link to the page with the
 * invoices, and Spara. Enter saves, Esc puts it away. A link pasted without
 * https:// is fine; one the rule refuses (lib/receipt-hunt/company-portals.ts)
 * is marked on the field and never sent. With `onRemove` it also offers a
 * quiet "Ta bort portalen" (a portal the company added, changed in place).
 */
export function PortalLinkForm({
  initialUrl = '',
  onSave,
  onCancel,
  onRemove,
  className,
}: {
  initialUrl?: string
  /**
   * Resolves null when it was saved (the form then stays as the caller
   * decides), or why it was not: said under the field, like a refused link.
   */
  onSave: (url: string) => Promise<string | null>
  onCancel: () => void
  /** Resolves null when removed, or why not, said under the field. */
  onRemove?: () => Promise<string | null>
  className?: string
}) {
  const t = useTranslations('inkorg')
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [value, setValue] = useState(initialUrl)
  const [invalid, setInvalid] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null)

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    const link = normalizePortalUrl(value)
    if (!link.ok) {
      // Said under the field (RowFailure), which also marks itself invalid.
      setInvalid(true)
      inputRef.current?.focus()
      return
    }
    setBusy('save')
    setFailure(null)
    try {
      setFailure(await onSave(link.url))
    } finally {
      setBusy(null)
    }
  }

  async function remove() {
    if (!onRemove || busy) return
    setBusy('remove')
    setFailure(null)
    try {
      setFailure(await onRemove())
    } finally {
      setBusy(null)
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    onCancel()
  }

  return (
    <form onSubmit={(e) => void submit(e)} className={cn('flex flex-wrap items-center gap-2 animate-fade-in', className)}>
      <Input
        ref={inputRef}
        type="text"
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(e) => {
          setValue(e.target.value)
          if (invalid) setInvalid(false)
        }}
        onKeyDown={onKeyDown}
        placeholder={t('portal_url_placeholder')}
        aria-label={t('portal_url_placeholder')}
        aria-invalid={invalid || undefined}
        disabled={busy !== null}
        className="h-9 min-w-0 flex-1 basis-56 text-[13px]"
      />
      <Button type="submit" variant="outline" loading={busy === 'save'} disabled={busy === 'remove'}>
        {t('portal_save')}
      </Button>
      {onRemove && (
        <button
          type="button"
          onClick={() => void remove()}
          disabled={busy !== null}
          className={cn(QUIET_LINK_CLASS, 'ml-2 disabled:opacity-50')}
        >
          {t('portal_remove')}
        </button>
      )}
      <RowFailure className="basis-full">{invalid ? t('portal_url_invalid') : failure}</RowFailure>
    </form>
  )
}
