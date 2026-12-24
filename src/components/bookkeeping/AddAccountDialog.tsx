'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFailure,
  DialogFooter,
} from '@/components/ui/dialog'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverFooter, SlideOverHeader } from '@/components/ui/slide-over'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ExclamationTriangleIcon } from '@/components/icons'
import { isStandardBASAccountNumber } from '@/lib/bookkeeping/bas-account-numbers'
import { classifyAccountClient as classifyAccount } from '@/lib/bookkeeping/account-classifier-client'
import { useBasReference } from '@/lib/bookkeeping/use-bas-reference'
import type { BASAccount } from '@/types'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { AccountVatTreatmentSelect } from './AccountVatTreatmentSelect'
import {
  defaultRateForVatTreatment,
  isVatTreatmentAllowedForAccountClass,
  type AccountVatTreatment,
} from '@/lib/vat/account-vat-treatment'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'

/**
 * The create path hands back the full row the API inserted. The reactivate
 * path only learns the account number back from /accounts/activate, and the
 * stored account is deliberately left untouched, so the rest is unknown here.
 * Every host refetches its own list and reads only account_number.
 */
type CreatedAccount = Partial<BASAccount> & { account_number: string }

interface AddAccountDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (account: CreatedAccount) => void
  initialAccountNumber?: string
  initialAccountName?: string
  /**
   * Over the chart of accounts the form opens as a drawer (V7 creation forms:
   * a small record is added over its list). Opened from inside another dialog
   * or drawer (a voucher line, an article) it stays the dialog on top of it.
   */
  drawer?: boolean
}

export function AddAccountDialog({
  open,
  onOpenChange,
  onCreated,
  initialAccountNumber,
  initialAccountName,
  drawer = false,
}: AddAccountDialogProps) {
  // Loads the BAS chart chunk after mount so classification and the
  // standard-account check get the authoritative answer once it lands.
  useBasReference()
  const t = useTranslations('chart_of_accounts')
  const tCommon = useTranslations('common')
  const [accountNumber, setAccountNumber] = useState('')
  const [accountName, setAccountName] = useState('')
  const [description, setDescription] = useState('')
  // "Standard moms": the moms-sats a booking line defaults to when this konto is
  // picked. 'none' = no default. SelectItem values are stringified decimals.
  const [defaultVatRate, setDefaultVatRate] = useState('none')
  const [defaultVatTreatment, setDefaultVatTreatment] = useState<AccountVatTreatment | 'none'>('none')
  const [sruCode, setSruCode] = useState('')
  const [normalBalance, setNormalBalance] = useState<'debit' | 'credit'>('debit')
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState('')
  // Set when the create failed because the number belongs to a deactivated
  // account. Creating it can never succeed (the unique constraint counts
  // inactive rows), so the dialog offers reactivation instead of a dead end.
  const [inactiveConflict, setInactiveConflict] = useState(false)

  // Apply prefill values whenever the dialog opens. Resetting on close happens
  // implicitly after a successful create; here we only need to seed inputs so
  // the user doesn't retype what the combobox already captured.
  useEffect(() => {
    if (!open) return
    const num = (initialAccountNumber ?? '').replace(/\D/g, '').slice(0, 4)
    setAccountNumber(num)
    setAccountName(initialAccountName ?? '')
    setDefaultVatRate('none')
    setDefaultVatTreatment('none')
    setError('')
    setInactiveConflict(false)
    if (num.length === 4) {
      setNormalBalance(classifyAccount(num).normal_balance)
    }
  }, [open, initialAccountNumber, initialAccountName])

  const isBASMatch = accountNumber.length === 4 && isStandardBASAccountNumber(accountNumber)
  const derived = accountNumber.length === 4 ? classifyAccount(accountNumber) : null

  async function handleCreate() {
    setError('')
    setInactiveConflict(false)

    if (!ACCOUNT_NUMBER_RE.test(accountNumber)) {
      setError(t('add_number_invalid'))
      return
    }

    if (!accountName.trim()) {
      setError(t('add_name_required'))
      return
    }

    setIsSaving(true)
    try {
      const response = await fetch('/api/bookkeeping/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          account_number: accountNumber,
          account_name: accountName.trim(),
          account_type: derived?.account_type || 'expense',
          normal_balance: normalBalance,
          description: description || null,
          default_vat_rate: defaultVatRate === 'none' ? null : parseFloat(defaultVatRate),
          default_vat_treatment: defaultVatTreatment === 'none' ? null : defaultVatTreatment,
          sru_code: sruCode || null,
        }),
      })

      if (!response.ok) {
        // Map the response itself, not `new Error(data.error)`: the route
        // answers thrown errors with the canonical envelope
        // `{ error: { code, message } }`, and the Error constructor would
        // stringify that object to "[object Object]", throwing away the
        // route's own Swedish reason. Passing the parsed body plus the status
        // resolves all three shapes (envelope, bare string, no body).
        const body = await response.json().catch(() => null)
        const code = (body as { error?: { code?: string } } | null)?.error?.code
        setInactiveConflict(code === 'ACCOUNT_EXISTS_INACTIVE')
        setError(getUserErrorMessage(body, { statusCode: response.status }))
        return
      }

      const { data: createdAccount } = await response.json() as { data: BASAccount }

      // Reset form
      setAccountNumber('')
      setAccountName('')
      setDescription('')
      setDefaultVatRate('none')
      setDefaultVatTreatment('none')
      setSruCode('')
      onCreated(createdAccount)
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error ? `${t('add_failed')}: ${getUserErrorMessage(err)}` : t('add_failed'))
    } finally {
      setIsSaving(false)
    }
  }

  // Recovery for ACCOUNT_EXISTS_INACTIVE: flip the existing account back on
  // instead of trying to insert a second row. The values typed into this form
  // are intentionally dropped - the account comes back exactly as it was, and
  // renaming it is the kontoplan's job, not a side effect of a failed create.
  async function handleReactivate() {
    setError('')
    setIsSaving(true)
    try {
      const response = await fetch('/api/bookkeeping/accounts/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account_numbers: [accountNumber] }),
      })

      if (!response.ok) {
        const body = await response.json().catch(() => null)
        setError(getUserErrorMessage(body, { statusCode: response.status }))
        return
      }

      setInactiveConflict(false)
      setAccountNumber('')
      setAccountName('')
      setDescription('')
      setDefaultVatRate('none')
      setDefaultVatTreatment('none')
      setSruCode('')
      onCreated({ account_number: accountNumber })
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error ? `${t('add_reactivate_failed')}: ${getUserErrorMessage(err)}` : t('add_reactivate_failed'))
    } finally {
      setIsSaving(false)
    }
  }

  // One wording for both shells.
  const title = t('add_title')
  const lead = t('add_lead')
  const fields = (
        <div className={drawer ? 'space-y-4' : 'space-y-4 py-2'}>
          {isBASMatch && (
            // Flat, as every block in a dialog or drawer (convention 13: no boxes inside).
            <div className="flex items-start gap-2">
              <ExclamationTriangleIcon className="h-4 w-4 text-attn mt-0.5 shrink-0" />
              <p className="text-sm text-attn">{t('add_bas_match', { number: accountNumber, tab: t('tab_bas_catalog') })}</p>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label>{t('add_number_label')}</Label>
              <Input
                value={accountNumber}
                onChange={(e) => {
                  const v = e.target.value.replace(/\D/g, '').slice(0, 4)
                  setAccountNumber(v)
                  const nextClass = v.length > 0 ? Number(v[0]) : null
                  if (
                    defaultVatTreatment !== 'none' &&
                    (nextClass === null || !isVatTreatmentAllowedForAccountClass(
                      defaultVatTreatment,
                      nextClass,
                    ))
                  ) {
                    setDefaultVatTreatment('none')
                  }
                  // The conflict is about a specific number; editing it makes
                  // the reactivate offer stale.
                  setInactiveConflict(false)
                  setError('')
                  if (v.length === 4) {
                    setNormalBalance(classifyAccount(v).normal_balance)
                  }
                }}
                placeholder={t('add_number_placeholder')}
                maxLength={4}
                className="font-mono"
              />
            </div>
            <div className="space-y-2">
              <Label>{t('add_normal_balance')}</Label>
              <Select value={normalBalance} onValueChange={(v) => { if (v) setNormalBalance(v as 'debit' | 'credit') }}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="debit">{t('add_debit')}</SelectItem>
                  <SelectItem value="credit">{t('add_credit')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {derived && (
            <p className="text-xs text-muted-foreground">
              {t('add_detected_type')}{' '}
              <span className="font-medium">{t('add_type', { type: derived.account_type })}</span>
            </p>
          )}

          <div className="space-y-2">
            <Label>{t('add_name_label')}</Label>
            <Input
              value={accountName}
              onChange={(e) => setAccountName(e.target.value)}
              placeholder={t('add_name_placeholder')}
            />
          </div>

          <div className="space-y-2">
            <Label>{t('add_description_label')} <span className="text-muted-foreground">{t('add_optional')}</span></Label>
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('add_description_placeholder')}
              rows={2}
            />
          </div>

          <AccountVatTreatmentSelect
            value={defaultVatTreatment}
            accountClass={derived ? Number(accountNumber.charAt(0)) : null}
            onValueChange={(treatment) => {
              setDefaultVatTreatment(treatment)
              if (treatment !== 'none' && defaultVatRate === 'none') {
                const rate = defaultRateForVatTreatment(treatment, Number(accountNumber.charAt(0)))
                if (rate !== null) setDefaultVatRate(String(rate))
              }
            }}
          />

          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label>{t('add_vat_label')} <span className="text-muted-foreground">{t('add_optional')}</span></Label>
              <Select value={defaultVatRate} onValueChange={setDefaultVatRate}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">{t('add_vat_no_default')}</SelectItem>
                  <SelectItem value="0">{t('add_vat_none')}</SelectItem>
                  <SelectItem value="0.25">{t('add_vat_rate', { rate: 25 })}</SelectItem>
                  <SelectItem value="0.12">{t('add_vat_rate', { rate: 12 })}</SelectItem>
                  <SelectItem value="0.06">{t('add_vat_rate', { rate: 6 })}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>{t('add_sru_label')} <span className="text-muted-foreground">{t('add_optional')}</span></Label>
              <Input
                value={sruCode}
                onChange={(e) => setSruCode(e.target.value)}
                placeholder={t('add_sru_placeholder')}
              />
            </div>
          </div>

          {inactiveConflict && (
            <div className="space-y-3">
              <p className="text-sm text-foreground">{error}</p>
              <Button
                type="button"
                onClick={() => void handleReactivate()}
                loading={isSaving}
              >
                {t('add_reactivate')}
              </Button>
            </div>
          )}
        </div>
  )
  const actions = (
    <>
          {/* A refused create is said in the footer, beside its primary (convention 17). */}
          {error && !inactiveConflict && <DialogFailure>{error}</DialogFailure>}
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {tCommon('cancel')}
          </Button>
          <Button
            onClick={handleCreate}
            disabled={inactiveConflict || accountNumber.length !== 4 || !accountName.trim()}
            loading={isSaving}
          >
            {t('add_submit')}
          </Button>
    </>
  )

  if (drawer) {
    return (
      <SlideOver open={open} onOpenChange={onOpenChange}>
        <SlideOverContent aria-describedby={undefined}>
          <SlideOverHeader title={title} kicker={lead} />
          <SlideOverBody>{fields}</SlideOverBody>
          <SlideOverFooter>{actions}</SlideOverFooter>
        </SlideOverContent>
      </SlideOver>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{lead}</DialogDescription>
        </DialogHeader>

        {fields}

        <DialogFooter>{actions}</DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
