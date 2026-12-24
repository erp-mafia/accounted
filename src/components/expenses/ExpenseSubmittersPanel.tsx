'use client'

/**
 * Medlemmar som skickar in utlägg, on the Utlägg page of an association: the
 * people who are not employed and have a login of their own for sending in
 * expenses (lib/expenses/expense-submitters.ts). A name and an email address
 * invite one; from the row a waiting invite is sent again, or the person is
 * taken off the list. What they send in waits for approval in
 * EmployeeExpenseReportsPanel above.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { DetailSection } from '@/components/ui/detail-section'
import {
  Dialog,
  DialogContent,
  DialogConsequence,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { TD_CLASS } from '@/components/ui/dry-table'
import { LoadError } from '@/components/ui/empty-state'
import { HelpPopover } from '@/components/ui/help-popover'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { ExpenseSubmitter } from '@/lib/expenses/expense-submitters'
import { cn } from '@/lib/utils'

const LIST_URL = '/api/expense-claims/submitters'

interface InviteAnswer {
  email: string
  invite_url: string
  email_sent: boolean
}

export function ExpenseSubmittersPanel({ canWrite, className }: { canWrite: boolean; className?: string }) {
  const t = useTranslations('expense_submitters')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [people, setPeople] = useState<ExpenseSubmitter[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  /** Which row, or 'add' for the form, is on its way. */
  const [busy, setBusy] = useState<string | null>(null)
  const [rowError, setRowError] = useState<string | null>(null)
  /** The link of an invite whose mail did not go out, for the company to share. */
  const [shareUrl, setShareUrl] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoadFailed(false)
    try {
      const res = await fetch(LIST_URL)
      if (!res.ok) throw new Error(String(res.status))
      const body = (await res.json()) as { data: ExpenseSubmitter[] }
      setPeople(body.data)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  /** Both ways an invite goes out. Answers what went wrong, or null. */
  const invite = async (
    url: string,
    person?: { name: string; email: string },
  ): Promise<{ message: string; code?: string } | null> => {
    setShareUrl(null)
    setRowError(null)
    try {
      const res = await fetch(url, {
        method: 'POST',
        ...(person ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(person) } : {}),
      })
      const body = (await res.json().catch(() => null)) as { data?: InviteAnswer; error?: { code?: string } } | null
      if (!res.ok || !body?.data) {
        return { message: getErrorMessage(body, { statusCode: res.status, locale }), code: body?.error?.code }
      }
      if (body.data.email_sent) toast({ title: t('sent', { email: body.data.email }) })
      else setShareUrl(body.data.invite_url)
      return null
    } catch (error) {
      return { message: getErrorMessage(error, { locale }) }
    }
  }

  const startAdd = () => {
    setName('')
    setEmail('')
    setAddError(null)
    setAdding(true)
  }

  const add = async (event: FormEvent) => {
    event.preventDefault()
    setBusy('add')
    setAddError(null)
    const refusal = await invite(LIST_URL, { name: name.trim(), email: email.trim() })
    // Added again within minutes of being removed: on the list, and only the
    // mail has to wait, which is said by the row that sends it.
    const onlyMailWaits = refusal?.code === 'EMPLOYEE_LOGIN_INVITE_COOLDOWN'
    if (refusal && !onlyMailWaits) setAddError(refusal.message)
    else setAdding(false)
    if (refusal && onlyMailWaits) setRowError(refusal.message)
    await load()
    setBusy(null)
  }

  const resend = async (person: ExpenseSubmitter) => {
    setBusy(person.id)
    setRowError((await invite(`${LIST_URL}/${person.id}`))?.message ?? null)
    await load()
    setBusy(null)
  }

  const remove = async (person: ExpenseSubmitter) => {
    setRowError(null)
    await confirm(
      {
        title: t('remove_title', { name: person.name }),
        description: t('remove_body'),
        confirmLabel: t('remove'),
        cancelLabel: t('cancel'),
      },
      async () => {
        const res = await fetch(`${LIST_URL}/${person.id}`, { method: 'DELETE' })
        if (!res.ok) {
          const body = await res.json().catch(() => null)
          setRowError(getErrorMessage(body, { statusCode: res.status, locale }))
        } else {
          setShareUrl(null)
        }
        await load()
      },
    )
  }

  return (
    <DetailSection
      className={className}
      kicker={t('title')}
      help={<HelpPopover>{t('help')}</HelpPopover>}
      aside={
        canWrite ? (
          <Button type="button" variant="outline" className="-my-1" onClick={startAdd}>
            {t('add')}
          </Button>
        ) : undefined
      }
    >
      {loadFailed ? (
        <LoadError title={t('load_failed')} onRetry={() => void load()} />
      ) : people === null ? null : people.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <div className="-mx-2 overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <tbody>
              {people.map((person) => (
                <tr key={person.id} className="group transition-colors duration-150 hover:bg-secondary/35">
                  <td className={cn(TD_CLASS, 'w-full max-w-0')}>
                    <div className="truncate" data-ph-mask="">
                      {person.name}
                    </div>
                    <div className="truncate text-xs text-muted-foreground" data-ph-mask="">
                      {person.email}
                    </div>
                    {/* On a phone the state goes under the address: beside it, the name had no room left. */}
                    <div className="text-xs text-muted-foreground sm:hidden">{t(`state_${person.state}`)}</div>
                  </td>
                  <td className={cn(TD_CLASS, 'whitespace-nowrap text-muted-foreground max-sm:hidden')}>
                    {t(`state_${person.state}`)}
                  </td>
                  {canWrite && (
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right')}>
                      <span className="inline-flex gap-1">
                        {person.state !== 'active' && (
                          <Button
                            type="button"
                            variant="row"
                            loading={busy === person.id}
                            disabled={busy !== null}
                            onClick={() => void resend(person)}
                          >
                            {t('resend')}
                          </Button>
                        )}
                        <Button type="button" variant="row" disabled={busy !== null} onClick={() => void remove(person)}>
                          {t('remove')}
                        </Button>
                      </span>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {shareUrl && (
        <div className="py-2 text-sm">
          <p className="text-foreground">{t('not_sent')}</p>
          <p className="mt-1 break-all text-muted-foreground" data-ph-mask="">
            {shareUrl}
          </p>
        </div>
      )}
      {rowError && (
        <p role="alert" className="py-2 text-sm text-foreground">
          {rowError}
        </p>
      )}

      <Dialog open={adding} onOpenChange={(open) => !open && busy === null && setAdding(false)}>
        <DialogContent size="confirm">
          <form onSubmit={(event) => void add(event)} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{t('add_title')}</DialogTitle>
              <DialogDescription>{t('add_body')}</DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5">
              <Label htmlFor="expense-submitter-name">{t('name')}</Label>
              <Input
                id="expense-submitter-name"
                value={name}
                maxLength={200}
                autoComplete="off"
                onChange={(event) => setName(event.target.value)}
                disabled={busy !== null}
                data-ph-mask=""
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="expense-submitter-email">{t('email')}</Label>
              <Input
                id="expense-submitter-email"
                type="email"
                value={email}
                maxLength={254}
                autoComplete="off"
                onChange={(event) => setEmail(event.target.value)}
                disabled={busy !== null}
                data-ph-mask=""
              />
            </div>
            <DialogFooter>
              {addError ? (
                <DialogFailure>{addError}</DialogFailure>
              ) : email.trim() ? (
                <DialogConsequence>
                  {/* data-ph-mask: the address is personal data */}
                  <span data-ph-mask="">{t('send_consequence', { email: email.trim() })}</span>
                </DialogConsequence>
              ) : null}
              <Button type="button" variant="ghost" onClick={() => setAdding(false)} disabled={busy !== null}>
                {t('cancel')}
              </Button>
              <Button type="submit" loading={busy === 'add'} disabled={busy !== null || !name.trim() || !email.trim()}>
                {t('send')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <DestructiveConfirmDialog {...dialogProps} />
    </DetailSection>
  )
}
