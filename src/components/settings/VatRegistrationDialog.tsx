'use client'

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import { PlusIcon, XMarkIcon } from '@/components/icons'
import { useVatPurposeLabel } from '@/components/settings/use-vat-purpose-label'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  holdEscapeWhileUnsaved,
  useDialogFailure,
  useEditedSinceOpen,
} from '@/components/ui/dialog'
import { HelpPopover } from '@/components/ui/help-popover'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { RIKSBANKEN_CURRENCIES } from '@/lib/currency/riksbanken-currencies'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useAccounts } from '@/lib/reference-data/hooks'
import { getAllCountryOptions, getCountryName } from '@/lib/vat/country-codes'
import {
  accountChanges,
  accountRows,
  accountUses,
  parseRegistrationRates,
  placeDraft,
  registrationRatesText,
  slotKey,
  type AccountDraft,
} from '@/lib/vat/vat-registration-form'
import {
  accountSuitsPurpose,
  isRegistrationCountry,
  planRegistrationAccounts,
  registrationDefaultCurrency,
  type VatRegistrationSlot,
} from '@/lib/vat/vat-registration-rules'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'

/**
 * One VAT registration in another country: its number, rates and period, and
 * which account each kind of sale and VAT is booked on. An account left empty
 * is added to the kontoplan on save, under the number its field shows. Mount
 * it per opening.
 */
export function VatRegistrationDialog({
  registration,
  registeredCountries,
  onClose,
  onSaved,
}: {
  /** Null adds one. */
  registration: VatRegistrationDto | null
  /** Countries with a live registration: not offered again. */
  registeredCountries: readonly string[]
  onClose: () => void
  onSaved: () => void
}) {
  const t = useTranslations('vat_registrations')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const purposeLabel = useVatPurposeLabel()
  const { toast } = useToast()
  const { canWrite, lockedTitle } = useViewerLock()
  const { edited, editProps } = useEditedSinceOpen()
  const { accounts: chart } = useAccounts(false)
  const ids = useId()

  const [country, setCountry] = useState(registration?.country ?? '')
  const [vatNumber, setVatNumber] = useState(registration?.vat_number ?? '')
  const [ratesText, setRatesText] = useState(() => registrationRatesText(registration?.rates ?? [], locale))
  const [currency, setCurrency] = useState(registration?.currency ?? '')
  const [validFrom, setValidFrom] = useState(registration?.valid_from ?? '')
  const [validTo, setValidTo] = useState(registration?.valid_to ?? '')
  const [drafts, setDrafts] = useState<AccountDraft[]>(() =>
    (registration?.accounts ?? []).map(({ account_name: _name, ...account }) => ({ ...account, id: account.account_number })),
  )
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useDialogFailure()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const countries = useMemo(
    () =>
      getAllCountryOptions(locale).filter(
        (option) => isRegistrationCountry(option.code) && !registeredCountries.includes(option.code),
      ),
    [locale, registeredCountries],
  )
  const rates = useMemo(() => parseRegistrationRates(ratesText), [ratesText])
  const nameOf = useMemo(() => new Map(chart.map((account) => [account.account_number, account.account_name])), [chart])

  const { needed, others } = accountRows(country, rates ?? [], drafts)
  const open = needed.filter((row) => row.draft === null).map((row) => row.slot)
  const planned = new Map(
    (
      planRegistrationAccounts(
        country,
        open,
        (number) => nameOf.has(number),
        drafts.map((draft) => draft.account_number),
      ) ?? []
    ).map((account) => [slotKey(account), account.account_number]),
  )
  const uses = accountUses(country, rates ?? [])

  const place = (slot: VatRegistrationSlot, accountNumber: string) =>
    setDrafts((current) =>
      placeDraft(registration?.accounts ?? [], current, {
        id: crypto.randomUUID(),
        account_number: accountNumber,
        ...slot,
        is_default: true,
      }),
    )
  const change = (id: string, patch: Partial<AccountDraft>) =>
    setDrafts((current) => current.map((draft) => (draft.id === id ? { ...draft, ...patch } : draft)))
  const remove = (id: string) => setDrafts((current) => current.filter((draft) => draft.id !== id))

  const accountField = (
    id: string,
    slot: VatRegistrationSlot,
    value: string,
    onChange: (accountNumber: string) => void,
  ) => (
    <AccountCombobox
      id={`${ids}-${id}`}
      value={value}
      accounts={chart.filter((account) => account.is_active && accountSuitsPurpose(account.account_number, slot.purpose))}
      onChange={onChange}
      inlineName={nameOf.get(value)}
      placeholder={planned.has(slotKey(slot)) ? t('new_account', { account: planned.get(slotKey(slot))! }) : t('choose_account')}
    />
  )

  async function send(body: Record<string, unknown>, done: string) {
    setFailure(null)
    setSaving(true)
    try {
      const res = await fetch(
        registration ? `/api/vat/registrations/${registration.vat_registration_id}` : '/api/vat/registrations',
        {
          method: registration ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      )
      if (!res.ok) {
        const json = await res.json().catch(() => null)
        setFailure(getErrorMessage(json, { statusCode: res.status, locale: locale as ErrorLocale }))
        return
      }
      toast({ title: done })
      onSaved()
      // Closed while it saved: the panel can have another dialog open by now.
      if (mounted.current) onClose()
    } catch {
      setFailure(t('save_failed'))
    } finally {
      setSaving(false)
    }
  }

  const save = () => {
    if (!rates) return
    if (drafts.some((draft) => draft.account_number === '')) {
      setFailure(t('row_without_account'))
      return
    }
    void send(
      {
        ...(registration ? {} : { country }),
        vat_number: vatNumber,
        rates,
        currency,
        valid_from: validFrom || null,
        valid_to: validTo || null,
        accounts: accountChanges(registration?.accounts ?? [], drafts),
        create_accounts: true,
      },
      t('saved'),
    )
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent size="wide" onEscapeKeyDown={(event) => holdEscapeWhileUnsaved(event, edited())}>
        <DialogHeader>
          <DialogTitle>
            {registration ? t('edit_title', { country: getCountryName(registration.country, locale) }) : t('add_title')}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-6" {...editProps}>
          <div className="grid gap-4 sm:grid-cols-2">
            {!registration && (
              <div className="space-y-2">
                <Label htmlFor={`${ids}-country`}>{t('country')}</Label>
                <Select
                  value={country}
                  onValueChange={(next) => {
                    setCountry(next)
                    setCurrency(registrationDefaultCurrency(next) ?? '')
                  }}
                >
                  <SelectTrigger id={`${ids}-country`}>
                    <SelectValue placeholder={t('country_placeholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {countries.map((option) => (
                      <SelectItem key={option.code} value={option.code}>
                        {option.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor={`${ids}-number`}>{t('vat_number')}</Label>
              <Input id={`${ids}-number`} autoComplete="off" value={vatNumber} onChange={(event) => setVatNumber(event.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${ids}-rates`}>{t('rates')}</Label>
              <Input
                id={`${ids}-rates`}
                autoComplete="off"
                placeholder={t('rates_placeholder')}
                value={ratesText}
                onChange={(event) => setRatesText(event.target.value)}
                aria-invalid={(ratesText.trim() !== '' && rates === null) || undefined}
              />
              {ratesText.trim() !== '' && rates === null && <p className="text-xs text-destructive">{t('rates_invalid')}</p>}
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${ids}-currency`}>{t('currency')}</Label>
              <Select value={currency} onValueChange={setCurrency}>
                <SelectTrigger id={`${ids}-currency`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {RIKSBANKEN_CURRENCIES.map((code) => (
                    <SelectItem key={code} value={code}>
                      {code}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${ids}-from`}>{t('valid_from')}</Label>
              <Input id={`${ids}-from`} type="date" value={validFrom} onChange={(event) => setValidFrom(event.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${ids}-to`}>{t('valid_to')}</Label>
              <Input id={`${ids}-to`} type="date" value={validTo} onChange={(event) => setValidTo(event.target.value)} />
            </div>
          </div>

          {country !== '' && rates !== null && (
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                {t('accounts')}
                <HelpPopover>{t('accounts_help')}</HelpPopover>
              </div>
              {needed.map(({ slot, draft }) => (
                <div key={slotKey(slot)} className="grid gap-x-4 gap-y-1 sm:grid-cols-2 sm:items-center">
                  <Label htmlFor={`${ids}-${slotKey(slot)}`} className="text-[13px] font-normal leading-normal text-foreground">
                    {purposeLabel(slot)}
                  </Label>
                  <div className="flex items-center gap-1">
                    <div className="min-w-0 flex-1">
                      {accountField(slotKey(slot), slot, draft?.account_number ?? '', (number) => place(slot, number))}
                    </div>
                    <Button
                      variant="ghost"
                      size="icon-toolbar"
                      className={draft ? undefined : 'invisible'}
                      aria-label={t('clear_account', { use: purposeLabel(slot) })}
                      onClick={() => draft && remove(draft.id)}
                    >
                      <XMarkIcon className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              ))}
              {others.map((draft) => (
                <div key={draft.id} className="grid gap-x-4 gap-y-1 sm:grid-cols-2 sm:items-center">
                  <Select
                    value={slotKey(draft)}
                    onValueChange={(key) => {
                      const use = uses.find((candidate) => slotKey(candidate) === key)
                      if (use) change(draft.id, { ...use, is_default: null })
                    }}
                  >
                    <SelectTrigger aria-label={t('use_label')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {(uses.some((use) => slotKey(use) === slotKey(draft)) ? uses : [draft, ...uses]).map((use) => (
                        <SelectItem key={slotKey(use)} value={slotKey(use)}>
                          {purposeLabel(use)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <div className="flex items-center gap-1">
                    <div className="min-w-0 flex-1">
                      <Label htmlFor={`${ids}-${draft.id}`} className="sr-only">
                        {t('account_for', { use: purposeLabel(draft) })}
                      </Label>
                      {accountField(draft.id, draft, draft.account_number, (number) => change(draft.id, { account_number: number }))}
                    </div>
                    <Button
                      variant="ghost"
                      size="icon-toolbar"
                      aria-label={t('clear_account', { use: purposeLabel(draft) })}
                      onClick={() => remove(draft.id)}
                    >
                      <XMarkIcon className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              ))}
              <Button
                variant="ghost"
                onClick={() =>
                  setDrafts((current) => [
                    ...current,
                    { id: crypto.randomUUID(), account_number: '', ...uses[0]!, is_default: null },
                  ])
                }
              >
                <PlusIcon className="h-4 w-4" />
                {t('add_account')}
              </Button>
            </div>
          )}
        </div>
        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          {registration && (
            <Button
              variant="ghost"
              className={failure ? undefined : 'sm:mr-auto'}
              disabled={saving || !canWrite}
              title={lockedTitle}
              onClick={() =>
                void send({ archived: !registration.archived }, registration.archived ? t('restored') : t('archived_done'))
              }
            >
              {registration.archived ? t('restore') : t('archive')}
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            onClick={save}
            loading={saving}
            disabled={!canWrite || !country || !vatNumber.trim() || !rates || !currency}
            title={lockedTitle}
          >
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
