'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { closeNorthmillLogin } from './payments-client'

/** A bank login is already open: ask whether to close it, then go on with what was asked for. */
export function NorthmillSessionActive({ onClosed }: { onClosed: () => void }) {
  const t = useTranslations('northmill_signing')
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false)
  async function close() {
    setBusy(true); setFailed(false)
    try { await closeNorthmillLogin() }
    catch { setFailed(true); setBusy(false); return }
    setBusy(false); onClosed()
  }
  return <div role="alert" className="space-y-3">
    <p className="text-sm">{t('session_open')}</p>
    <p className="text-sm text-muted-foreground">{t('session_open_help')}</p>
    {failed && <p className="text-sm text-destructive">{t('session_close_failed')}</p>}
    <Button onClick={() => void close()} disabled={busy} loading={busy}>{t('session_close')}</Button>
  </div>
}
