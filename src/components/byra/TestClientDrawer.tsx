'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverFooter, SlideOverHeader } from '@/components/ui/slide-over'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import type { TestClient } from '@/lib/byra/test-client'

/**
 * The byrå's test client (lib/byra/test-client.ts), from the Åtkomst header:
 * what it is, made with one press, opened, or taken away. A client whose
 * books are made up and from which nothing leaves, for building and trying a
 * connection before it reaches a real client.
 */
export function TestClientAction({ testClient }: { testClient: TestClient | null }) {
  const t = useTranslations('byra_access')
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        {t('test_client_button')}
      </Button>
      <SlideOver open={open} onOpenChange={setOpen}>
        <SlideOverContent aria-describedby={undefined}>
          <TestClientBody testClient={testClient} />
        </SlideOverContent>
      </SlideOver>
    </>
  )
}

function useTestClientRequest(): { send: (method: 'POST' | 'DELETE') => Promise<void>; busy: 'POST' | 'DELETE' | null; error: string | null } {
  const router = useRouter()
  const [busy, setBusy] = useState<'POST' | 'DELETE' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const send = async (method: 'POST' | 'DELETE') => {
    setBusy(method)
    setError(null)
    try {
      const res = await fetch('/api/byra/test-client', { method })
      if (!res.ok) throw await res.json().catch(() => new Error(String(res.status)))
      router.refresh()
    } catch (err) {
      setError(getErrorMessage(err))
    } finally {
      setBusy(null)
    }
  }
  return { send, busy, error }
}

function TestClientBody({ testClient }: { testClient: TestClient | null }) {
  const t = useTranslations('byra_access')
  const { send, busy, error } = useTestClientRequest()
  const [confirming, setConfirming] = useState(false)

  return (
    <>
      <SlideOverHeader kicker={t('test_client_kicker')} title={testClient?.name ?? t('test_client_title')} />
      <SlideOverBody className="space-y-4 text-sm">
        <p>{t('test_client_what')}</p>
        <p className="text-muted-foreground">{t('test_client_keys')}</p>
        {busy === 'POST' && <p className="text-muted-foreground">{t('test_client_creating')}</p>}
        {confirming && testClient && <p>{t('test_client_remove_note')}</p>}
      </SlideOverBody>
      <SlideOverFooter>
        {error && (
          <p role="alert" className="mr-auto min-w-0 text-xs text-destructive">
            {error}
          </p>
        )}
        {testClient ? (
          <>
            <Button
              variant={confirming ? 'destructive' : 'outline'}
              loading={busy === 'DELETE'}
              onClick={async () => {
                if (!confirming) {
                  setConfirming(true)
                  return
                }
                await send('DELETE')
                setConfirming(false)
              }}
            >
              {t(confirming ? 'test_client_remove_confirm' : 'test_client_remove')}
            </Button>
            <Button asChild>
              <Link href={`/oppna/${testClient.companyId}`}>{t('test_client_open')}</Link>
            </Button>
          </>
        ) : (
          <Button loading={busy === 'POST'} onClick={() => send('POST')}>
            {t('test_client_create')}
          </Button>
        )}
      </SlideOverFooter>
    </>
  )
}
