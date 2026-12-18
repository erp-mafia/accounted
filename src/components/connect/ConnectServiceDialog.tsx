'use client'

import { useTranslations } from 'next-intl'
import { ConnectDialog, type ConnectRefusal } from './ConnectDialog'
import { useConnectCopy, type ConnectServiceAsk } from './connect-services'

/**
 * The connect dialog of one service (connect-services.tsx), loaded on the
 * first press (use-connect-dialog.tsx). A refusal with no sentence of its
 * own (the request never answered) says the general one.
 */
export function ConnectServiceDialog({
  open,
  onOpenChange,
  busy,
  refusal,
  onContinue,
  ...ask
}: ConnectServiceAsk & {
  open: boolean
  onOpenChange: (open: boolean) => void
  busy: boolean
  refusal: ConnectRefusal | null
  onContinue: () => void
}) {
  const t = useTranslations('connect_dialog')
  const copy = useConnectCopy(ask)
  return (
    <ConnectDialog
      open={open}
      onOpenChange={onOpenChange}
      picture={copy.picture}
      title={copy.title}
      lines={copy.lines}
      continueLabel={copy.continueLabel}
      busy={busy}
      refusal={refusal ? { ...refusal, text: refusal.text || t('failed') } : null}
      onContinue={onContinue}
      continueDisabled={ask.continueDisabled}
    >
      {ask.fields || ask.hint ? (
        <div className="space-y-3">
          {ask.fields}
          {ask.hint ? <div className="space-y-1 text-xs text-muted-foreground">{ask.hint}</div> : null}
        </div>
      ) : null}
    </ConnectDialog>
  )
}
