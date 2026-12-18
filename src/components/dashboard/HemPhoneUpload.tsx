'use client'

import { createContext, useContext } from 'react'
import { ArrowUpTrayIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'

/**
 * The shell's "Ladda upp underlag" as the page under it may offer it: the
 * Att göra area's create action, which the sidebar shows beside Hem from md
 * up. DashboardNav provides it around the page, after the same gates the
 * sidebar applies (the inbox module, the role, a brand that hides the inbox),
 * so a phone offers it exactly where a wide screen does. Null when this
 * person has no upload here.
 */
export interface ShellUpload {
  /** "Ladda upp underlag" at rest; the count of files while they go up. */
  label: string
  /** Opens the file dialog; called from the click itself, as browsers require. */
  pick: () => void
  busy: boolean
}

export const ShellUploadContext = createContext<ShellUpload | null>(null)

/**
 * Hem's top bar on a phone: the upload, one tap from the start page. The
 * phone has no sidebar, so without this the way to a receipt photo was
 * Mer, Dokument, Inkommande and then Ladda upp. It is the shell's own
 * upload (one queue, the same toasts), drawn where the bar has room: the
 * page's primary, Börja, is a full-width button in the page on a phone.
 */
export function HemPhoneUpload() {
  const upload = useContext(ShellUploadContext)
  if (!upload) return null
  return (
    <Button variant="outline" size="toolbar" className="md:hidden" onClick={upload.pick} loading={upload.busy}>
      {!upload.busy && <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />}
      {upload.label}
    </Button>
  )
}
