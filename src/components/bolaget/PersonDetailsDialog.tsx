'use client'

import { useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { SettingsSelect } from '@/components/settings/SettingsRows'
import { useToast } from '@/components/ui/use-toast'
import { cn } from '@/lib/utils'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { getCountryOptions } from '@/lib/vat/country-codes'
import type { RegisterParty } from '@/lib/bolaget/types'
import { FooterNote } from './footer-note'

/** The dialog's fields as typed: the personnummer, other id and TIN are typed afresh, never shown. */
type PersonForm = Record<string, string> & { party_id: string; name: string }

function formFor(p: RegisterParty): PersonForm {
  return {
    party_id: p.party_id,
    name: p.name,
    new_name: p.name,
    org_number: p.org_number ?? '',
    org_number_on_file: p.org_number ?? '',
    kind: p.kind,
    personnummer: '',
    birth_date: p.birth_date ?? '',
    foreign_id: '',
    address_line1: p.address?.line1 ?? '',
    address_line2: p.address?.line2 ?? '',
    postal_code: p.address?.postal_code ?? '',
    city: p.address?.city ?? '',
    country: p.address?.country ?? '',
    email: p.email ?? '',
    masked: p.personnummer_masked ?? '',
    foreign_masked: p.foreign_id_masked ?? '',
    tin: '',
    tin_masked: p.tin_masked ?? '',
    tin_country: p.tin_country ?? '',
    tin_country_on_file: p.tin_country ?? '',
  }
}

interface PersonDetailsDialogProps {
  /** The party whose particulars are edited; null closes the dialog. */
  person: RegisterParty | null
  /** The line under the fields: why the page asks for these particulars. */
  hint: string
  /**
   * Whether an entry of the aktiebok names the party: the database then
   * enters a changed name or organisationsnummer in the register as a dated
   * note (parties_share_register_note), said before the save.
   */
  nameChangeNoted: boolean
  onClose: () => void
  onSaved: () => Promise<void> | void
}

/**
 * A register party's name, identity and postal address (and, for someone
 * abroad, the foreign TIN with its country): the one form that keeps them,
 * saved through PATCH /api/bolaget/people/{partyId}. Opened from a holder in
 * the aktiebok and from a KU20 recipient, who need not be in the aktiebok.
 */
export function PersonDetailsDialog({ person, hint, nameChangeNoted, onClose, onSaved }: PersonDetailsDialogProps) {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open={Boolean(person)} onOpenChange={(open) => (open || busy ? null : onClose())}>
      <DialogContent size="form">
        {person && (
          <PersonDetailsForm
            key={person.party_id}
            person={person}
            hint={hint}
            nameChangeNoted={nameChangeNoted}
            busy={busy}
            setBusy={setBusy}
            onClose={onClose}
            onSaved={onSaved}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function PersonDetailsForm({
  person,
  hint,
  nameChangeNoted,
  busy,
  setBusy,
  onClose,
  onSaved,
}: Omit<PersonDetailsDialogProps, 'person'> & { person: RegisterParty; busy: boolean; setBusy: (busy: boolean) => void }) {
  const t = useTranslations('bolaget_aktiebok')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [form, setForm] = useState<PersonForm>(() => formFor(person))
  const [failure, setFailure] = useState<string | null>(null)
  const countryOptions = useMemo(() => getCountryOptions(locale), [locale])
  // A country on file that the picker does not offer stays choosable, so opening the dialog never changes it.
  const storedCountry = person.address?.country ?? ''

  const field = (key: string) => ({
    id: `pd-${key}`,
    value: form[key] ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setForm({ ...form, [key]: e.target.value }),
  })

  async function save() {
    const newName = form.new_name.trim()
    if (!newName) {
      setFailure(t('person_name_required'))
      return
    }
    setFailure(null)
    setBusy(true)
    try {
      const payload: Record<string, unknown> = {
        // Sent only when changed: a change of a party the aktiebok names is entered in it as a note.
        ...(newName !== form.name ? { name: newName } : {}),
        ...(form.kind === 'company' && form.org_number.trim() !== form.org_number_on_file ? { org_number: form.org_number.trim() || null } : {}),
        address_line1: form.address_line1,
        address_line2: form.address_line2,
        postal_code: form.postal_code,
        city: form.city,
        country: form.country || null,
        email: form.email,
      }
      if (form.personnummer.trim()) payload.personnummer = form.personnummer.trim()
      if (form.birth_date) payload.birth_date = form.birth_date
      if (form.foreign_id.trim()) payload.foreign_id = form.foreign_id.trim()
      // The TIN is typed afresh like the personnummer; its country goes with it, or alone when changed.
      if (form.tin.trim()) payload.tin = form.tin.trim()
      if (form.tin.trim() || form.tin_country !== form.tin_country_on_file) payload.tin_country = form.tin_country || null
      const res = await fetch(`/api/bolaget/people/${form.party_id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setFailure(getErrorMessage(body, { locale, fallback: t('person_failed') }))
        return
      }
      toast({ title: t('person_saved') })
      onClose()
      await onSaved()
    } catch {
      // No answer: said in the dialog, with what was typed still in it.
      setFailure(t('unreachable_save'))
    } finally {
      setBusy(false)
    }
  }

  const identityChanged = form.new_name.trim() !== form.name || (form.kind === 'company' && form.org_number.trim() !== form.org_number_on_file)

  return (
    <>
      <DialogHeader>
        <DialogTitle data-ph-mask="">{form.name}</DialogTitle>
      </DialogHeader>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className={cn('space-y-1', form.kind === 'company' ? '' : 'sm:col-span-2')}>
          <Label htmlFor="pd-new_name">{t('field_name')}</Label>
          <Input {...field('new_name')} maxLength={200} data-ph-mask="" />
        </div>
        {form.kind === 'company' && (
          <div className="space-y-1">
            <Label htmlFor="pd-org_number">{t('field_org_number')}</Label>
            <Input {...field('org_number')} maxLength={13} className="tabular-nums" />
          </div>
        )}
        {form.kind === 'person' && (
          <>
            <div className="space-y-1">
              <Label htmlFor="pd-personnummer">{t('field_personnummer')}</Label>
              <Input
                {...field('personnummer')}
                placeholder={form.masked || t('personnummer_placeholder')}
                autoComplete="off"
                maxLength={13}
                className="tabular-nums"
                data-ph-mask=""
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="pd-birth_date">{t('field_birth_date')}</Label>
              <Input {...field('birth_date')} type="date" className="tabular-nums" />
            </div>
          </>
        )}
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="pd-foreign_id" optional>
            {t('field_foreign_id')}
          </Label>
          <Input {...field('foreign_id')} placeholder={form.foreign_masked} autoComplete="off" maxLength={64} className="tabular-nums" data-ph-mask="" />
        </div>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="pd-address_line1">{t('field_address')}</Label>
          <Input {...field('address_line1')} maxLength={200} data-ph-mask="" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="pd-postal_code">{t('field_postal_code')}</Label>
          <Input {...field('postal_code')} maxLength={20} className="tabular-nums" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="pd-city">{t('field_city')}</Label>
          <Input {...field('city')} maxLength={100} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="pd-country">{t('field_country')}</Label>
          {/* A country is stored as its two-letter code: picked by name, never typed ("Sverige" became "SV"). */}
          <SettingsSelect {...field('country')}>
            <option value="">{t('country_none')}</option>
            {storedCountry && !countryOptions.some((option) => option.code === storedCountry) && <option value={storedCountry}>{storedCountry}</option>}
            {countryOptions.map((option) => (
              <option key={option.code} value={option.code}>
                {locale === 'en' ? option.nameEn : option.name}
              </option>
            ))}
          </SettingsSelect>
        </div>
        {/* A person living abroad: the kontrolluppgift states the foreign TIN and its country (fields 252 and 076). */}
        {form.kind === 'person' && ((form.country && form.country !== 'SE') || form.tin_masked) && (
          <>
            <div className="space-y-1">
              <Label htmlFor="pd-tin" optional>
                {t('field_tin')}
              </Label>
              <Input {...field('tin')} placeholder={form.tin_masked} autoComplete="off" maxLength={20} className="tabular-nums" data-ph-mask="" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="pd-tin_country">{t('field_tin_country')}</Label>
              <SettingsSelect {...field('tin_country')}>
                <option value="">{t('country_none')}</option>
                {form.tin_country_on_file && !countryOptions.some((option) => option.code === form.tin_country_on_file) && (
                  <option value={form.tin_country_on_file}>{form.tin_country_on_file}</option>
                )}
                {countryOptions.map((option) => (
                  <option key={option.code} value={option.code}>
                    {locale === 'en' ? option.nameEn : option.name}
                  </option>
                ))}
              </SettingsSelect>
            </div>
            <p className="text-xs text-muted-foreground sm:col-span-2">{t('tin_hint')}</p>
          </>
        )}
        <div className="space-y-1">
          <Label htmlFor="pd-email">{t('field_email')}</Label>
          <Input {...field('email')} type="email" maxLength={254} data-ph-mask="" />
        </div>
        <p className="text-xs text-muted-foreground sm:col-span-2">{hint}</p>
      </div>
      <DialogFooter>
        {/* A changed name or organisationsnummer of a party the aktiebok names is entered there by the database: said before the save. */}
        <FooterNote failure={failure}>{nameChangeNoted && identityChanged ? t('person_name_consequence') : null}</FooterNote>
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          {t('cancel')}
        </Button>
        <Button onClick={() => void save()} loading={busy}>
          {t('save')}
        </Button>
      </DialogFooter>
    </>
  )
}
