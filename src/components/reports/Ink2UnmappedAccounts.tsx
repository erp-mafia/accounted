'use client'

import { useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { formatWholeKronor } from '@/components/reports/DeclarationRutaRow'
import { ink2rRutaLabel, type Ink2UnmappedAccount, type INK2RSRUCode } from '@/lib/reports/ink2/types'

/**
 * The accounts whose balance no INK2R field takes, each with the fields that
 * fit it (lib/reports/ink2/field-choices.ts), so the company can put it on
 * the form here instead of typing an SRU code from memory in the chart of
 * accounts. The choice is saved as the account's SRU code, which the engine
 * files it on. The field of the post the årsredovisning shows the account
 * under is proposed, so INK2R and the årsredovisning stay alike; the company
 * saves it or picks another. An account with no field to choose, or not in
 * the chart, keeps only the warning.
 */
export function Ink2UnmappedAccounts({
  accounts,
  edition,
  onSaved,
}: {
  accounts: Ink2UnmappedAccount[]
  /** The field table edition the labels follow (INK2Declaration.fieldTableEdition). */
  edition: string
  onSaved: () => void
}) {
  const t = useTranslations('reports')
  const locale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  const [drafts, setDrafts] = useState<Record<string, INK2RSRUCode>>({})
  // The accounts saved since this list came: hidden until the reloaded
  // declaration replaces the list, so the proposal never shows again over a
  // pick just saved, nor saves over it.
  const [saved, setSaved] = useState<{ list: Ink2UnmappedAccount[]; accounts: string[] }>({ list: accounts, accounts: [] })
  // The list the declaration holds now: a save that ends after an earlier
  // save's reload marks its accounts against that list, not the one it began on.
  const currentList = useRef(accounts)
  useEffect(() => {
    currentList.current = accounts
  }, [accounts])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const savedHere = saved.list === accounts ? saved.accounts : []
  const choosable = accounts.filter(
    (account) => account.inChart && account.choices.length > 0 && !savedHere.includes(account.accountNumber),
  )
  if (choosable.length === 0) return null
  const fieldOf = (account: Ink2UnmappedAccount) => drafts[account.accountNumber] ?? account.suggested ?? undefined
  const picked = choosable.filter((account) => fieldOf(account))

  async function save() {
    setSaving(true)
    setError(null)
    const done: string[] = []
    const failed: string[] = []
    let reason: string | null = null
    // Each account on its own: one that fails does not hold back the others,
    // and stays picked to save again.
    for (const account of picked) {
      try {
        const res = await fetch(`/api/bookkeeping/accounts/${encodeURIComponent(account.accountNumber)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sru_code: fieldOf(account) }),
        })
        if (res.ok) {
          done.push(account.accountNumber)
          continue
        }
        const json = await res.json().catch(() => null)
        reason ??= json ? getErrorMessage(json.error ?? json, { locale, fallback: '' }) || null : null
      } catch {
        // No answer: the account stays picked.
      }
      failed.push(account.accountNumber)
    }
    setSaving(false)
    if (failed.length > 0) {
      setError([t('ink2_unmapped_failed', { accounts: failed.join(', ') }), reason].filter(Boolean).join(' '))
    }
    if (done.length > 0) {
      const list = currentList.current
      setSaved((prev) => ({ list, accounts: [...(prev.list === list ? prev.accounts : []), ...done] }))
      setDrafts((prev) => Object.fromEntries(Object.entries(prev).filter(([account]) => !done.includes(account))))
      onSaved()
    }
  }

  return (
    <div className="space-y-3 text-sm text-muted-foreground">
      <p className="font-medium text-foreground">{t('ink2_unmapped_title')}</p>
      <p>{t('ink2_unmapped_intro')}</p>
      <div className="space-y-2">
        {choosable.map((account) => (
          <div key={account.accountNumber} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border p-3">
            <div className="min-w-48 flex-1">
              <p className="text-foreground">
                {account.accountName ? `${account.accountNumber} ${account.accountName}` : account.accountNumber}
              </p>
              <p>{t('ink2_unmapped_balance', { amount: formatWholeKronor(account.balance) })}</p>
            </div>
            <Select
              value={fieldOf(account)}
              onValueChange={(value) => setDrafts((prev) => ({ ...prev, [account.accountNumber]: value as INK2RSRUCode }))}
              disabled={!canWrite || saving}
            >
              <SelectTrigger className="w-full sm:w-96" aria-label={t('ink2_unmapped_field', { account: account.accountNumber })}>
                <SelectValue placeholder={t('ink2_unmapped_choose')} />
              </SelectTrigger>
              <SelectContent>
                {account.choices.map((code) => (
                  <SelectItem key={code} value={code}>
                    {`${code} ${ink2rRutaLabel(code, edition)}`}
                    {code === account.suggested && ` (${t('ink2_unmapped_suggested')})`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="toolbar" disabled={!canWrite || saving || picked.length === 0} loading={saving} onClick={() => void save()}>
          {t('ink2_unmapped_save')}
        </Button>
      </div>
      <RowFailure>{error}</RowFailure>
    </div>
  )
}
