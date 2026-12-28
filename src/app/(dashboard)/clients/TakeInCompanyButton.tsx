'use client'

import { useRef, useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { SpinnerIcon } from '@/components/icons'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useToast } from '@/components/ui/use-toast'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { TakeInCandidate } from '@/lib/clients/take-in'

/**
 * "Lägg till befintligt bolag": the byrå's owners and admins ask the owner of a
 * company they already belong to (the customer invited them) to move it into
 * the client list (GET/POST /api/clients/take-in). The owner answers in the
 * company; until then the row says the byrå waits on the owner. A company the
 * byrå person owns themselves has nobody else to ask: its row moves it in
 * after one confirm in the row. Rendered only for byrå owner/admin; the route
 * enforces the same gate.
 *
 * With `notice`, the trigger is the client list's attention line about the
 * companies outside it (the page counts them) instead of the toolbar button;
 * the dialog is the same.
 */
export default function TakeInCompanyButton(
  // What opens the dialog: the line above the list, or a control the caller draws.
  props: { notice: { text: string; action: string } } | { trigger: (open: () => void) => ReactNode },
) {
  const t = useTranslations('clients')
  const router = useRouter()
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [open, setOpen] = useState(false)
  const [companies, setCompanies] = useState<TakeInCandidate[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [askingId, setAskingId] = useState<string | null>(null)
  // A request that failed is said under its company's row, where it was pressed.
  const { failureFor, fail: failRow, clear: clearRow } = useRowFailure()
  // The owned company whose move waits on its one confirm.
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  // An ask or a move landed while the dialog was open: the page reads again when it closes.
  const changed = useRef(false)

  function openDialog() {
    setOpen(true)
    void load()
  }

  function onOpenChange(next: boolean) {
    setOpen(next)
    if (!next && changed.current) {
      changed.current = false
      // The client list now holds a company moved in, and the notice above it
      // no longer counts one asked about or moved in. On close, not at once:
      // the notice that opened this dialog may leave the page with it.
      router.refresh()
    }
  }

  async function load() {
    setConfirmingId(null)
    setCompanies(null)
    setLoadFailed(false)
    const res = await fetch('/api/clients/take-in').catch(() => {
      // A network failure is shown below as the list that could not be loaded.
      return null
    })
    const body = res ? ((await res.json().catch(() => ({}))) as { data?: { companies?: TakeInCandidate[] } }) : {}
    if (!res?.ok || !body.data?.companies) {
      setLoadFailed(true)
      return
    }
    setCompanies(body.data.companies)
  }

  async function ask(companyId: string) {
    if (askingId) return
    setAskingId(companyId)
    clearRow()
    const res = await fetch('/api/clients/take-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ company_id: companyId }),
    }).catch(() => {
      // A network failure is said under the row below; nothing was asked.
      return null
    })
    const body = res ? ((await res.json().catch(() => ({}))) as { data?: { email_sent?: boolean; moved?: boolean }; error?: unknown }) : {}
    setAskingId(null)
    setConfirmingId(null)
    const owned = companies?.find((c) => c.companyId === companyId)?.ownedByYou ?? false
    if (!res?.ok || !body.data) {
      failRow(companyId, `${owned ? t('take_in_move_failed') : t('take_in_failed')}: ${getErrorMessage(body, { locale, statusCode: res?.status })}`)
      return
    }
    changed.current = true
    if (body.data.moved) {
      const name = companies?.find((c) => c.companyId === companyId)?.name ?? ''
      setCompanies((rows) => rows?.filter((c) => c.companyId !== companyId) ?? rows)
      toast({ title: t('take_in_moved', { company: name }) })
      return
    }
    setCompanies((rows) => rows?.map((c) => (c.companyId === companyId ? { ...c, pending: true } : c)) ?? rows)
    toast({ title: body.data.email_sent ? t('take_in_asked_mailed') : t('take_in_asked') })
  }

  return (
    <>
      {'notice' in props ? (
        <AttnLine action={{ label: props.notice.action, onClick: openDialog }}>{props.notice.text}</AttnLine>
      ) : (
        props.trigger(openDialog)
      )}
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('take_in_title')}</DialogTitle>
            <DialogDescription>{t('take_in_description')}</DialogDescription>
          </DialogHeader>
          {loadFailed ? (
            <p className="text-sm text-muted-foreground">{t('take_in_load_failed')}</p>
          ) : companies === null ? (
            <div className="flex justify-center py-4" aria-busy>
              <SpinnerIcon className="h-4 w-4 animate-spin text-muted-foreground" />
            </div>
          ) : companies.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('take_in_empty')}</p>
          ) : (
            <ul className="max-h-80 overflow-y-auto">
              {companies.map((c) => (
                <li key={c.companyId} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b-hairline py-2.5 last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-foreground">{c.name}</p>
                    {confirmingId === c.companyId ? (
                      <p className="text-xs text-muted-foreground">{t('take_in_move_confirm')}</p>
                    ) : (
                      c.orgNumber && <p className="text-xs text-muted-foreground tabular-nums">{c.orgNumber}</p>
                    )}
                  </div>
                  {c.ownedByYou ? (
                    confirmingId === c.companyId ? (
                      <div className="flex items-center gap-2">
                        <Button size="toolbar" variant="ghost" disabled={askingId !== null} onClick={() => setConfirmingId(null)}>
                          {t('cancel')}
                        </Button>
                        <Button
                          size="toolbar"
                          loading={askingId === c.companyId}
                          disabled={askingId !== null}
                          onClick={() => void ask(c.companyId)}
                        >
                          {t('take_in_move')}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        size="toolbar"
                        variant="outline"
                        disabled={askingId !== null}
                        onClick={() => setConfirmingId(c.companyId)}
                      >
                        {t('take_in_move')}
                      </Button>
                    )
                  ) : c.pending ? (
                    <Badge variant="secondary">{t('take_in_waiting')}</Badge>
                  ) : c.declined ? (
                    <Badge variant="secondary">{t('take_in_declined')}</Badge>
                  ) : (
                    <Button
                      size="toolbar"
                      variant="outline"
                      loading={askingId === c.companyId}
                      disabled={askingId !== null}
                      onClick={() => void ask(c.companyId)}
                    >
                      {t('take_in_ask')}
                    </Button>
                  )}
                  <RowFailure className="basis-full">{failureFor(c.companyId)}</RowFailure>
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
