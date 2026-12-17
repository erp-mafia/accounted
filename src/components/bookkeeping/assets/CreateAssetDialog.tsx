'use client'

import { useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { ChevronRightIcon } from '@/components/icons'
import { useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import { HelpPopover } from '@/components/ui/help-popover'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { formatCurrency } from '@/lib/utils'
import type { AssetAcquisitionType, AssetCategory, K3Component } from '@/types'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { roundOre } from '@/lib/money'
import { validateOpeningDepreciation } from '@/lib/bokslut/assets/opening-depreciation'
import { todayIsoStockholm } from '@/lib/dates/iso'
import {
  AssetComponentsEditor,
  componentDraftsTotal,
  newComponentDraft,
  parseComponentDrafts,
  type ComponentDraft,
} from './AssetComponentsEditor'
import {
  AssetIdentificationFields,
  identificationFrom,
  identificationPayload,
  saveAssetIdentification,
  useAssetIdentification,
} from './AssetIdentificationFields'
import { AssetAcquisitionTypeField } from './AssetAcquisitionTypeField'
import { arrivesDepreciated } from '@/lib/bokslut/assets/acquisition-type'
import { typedAssetAccountIssues } from '@/lib/bokslut/assets/asset-account-ranges'
import {
  AssetAccountFields,
  EMPTY_ASSET_ACCOUNTS,
  useAssetAccountIssueMessage,
  type AssetAccountDraft,
} from './AssetAccountFields'

interface CreateAssetDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => void
}

// Defaults are K2-redovisning (BFNAR 2016:10) schablon, NOT skattemässig
// avskrivning. Building / markanläggning values are conservative: IL 19/20
// kap may allow longer (50 yr) or shorter (10 yr) depending on byggnadstyp.
// Mark (land) is never depreciated: no years, its label from the messages.
// A förbättringsutgift på annans fastighet (1120/1129, 7840) prefills 5
// years; its label is from the messages too.
const CATEGORY_OPTIONS: { value: AssetCategory; label: string; defaultYears: number }[] = [
  { value: 'computer', label: 'Dator / IT-utrustning', defaultYears: 3 },
  { value: 'equipment', label: 'Inventarier', defaultYears: 5 },
  { value: 'machinery', label: 'Maskiner', defaultYears: 10 },
  { value: 'vehicle', label: 'Fordon', defaultYears: 5 },
  { value: 'building', label: 'Byggnad', defaultYears: 25 },
  { value: 'leasehold_improvement', label: '', defaultYears: 5 },
  { value: 'land', label: '', defaultYears: 0 },
  { value: 'land_improvement', label: 'Markanläggning', defaultYears: 10 },
  { value: 'immaterial', label: 'Immateriell tillgång', defaultYears: 5 },
  { value: 'other_tangible', label: 'Övrig materiell tillgång', defaultYears: 5 },
]

// An account left empty is not sent: the server resolves the default
// (defaultAccountsForCategory in lib/bokslut/assets/asset-service.ts,
// framework-aware for immaterial: 1090/1099 for K2, 1010/1019 for K3), so
// this dialog never holds a second copy of that rule. Only an account the
// user picks is sent, judged first by the API's own rule
// (typedAssetAccountIssues).

export function CreateAssetDialog({ open, onOpenChange, onCreated }: CreateAssetDialogProps) {
  const t = useTranslations('assets')
  const { toast } = useToast()
  // useCompanyOptional so the dialog still works in tests / storyboards
  // that don't wrap it in CompanyProvider. K3 features simply hide.
  const companyCtx = useCompanyOptional()
  const isK3 = companyCtx?.company?.accounting_framework === 'k3'

  const [name, setName] = useState('')
  const [category, setCategory] = useState<AssetCategory>('equipment')
  const [acquisitionDate, setAcquisitionDate] = useState(
    todayIsoStockholm(),
  )
  const [acquisitionCost, setAcquisitionCost] = useState('')
  const [acquisitionType, setAcquisitionType] = useState<AssetAcquisitionType>('purchase')
  const [usefulLifeYears, setUsefulLifeYears] = useState('5')
  // An asset taken over in a fusion or an omklassificering is depreciated
  // over what remains of its life from the day it came in, which is seldom
  // whole years: stated in months, and never prefilled (a default would be
  // the full life, and the plan would then run far too slowly).
  const [remainingLifeMonths, setRemainingLifeMonths] = useState('')
  const takenOver = arrivesDepreciated(acquisitionType)
  // K3 17.18: when the asset can be used, if later than the acquisition.
  const [startDate, setStartDate] = useState('')
  // K3 aktiveringsmodell: the company's own development (1010/1019).
  const [internallyGenerated, setInternallyGenerated] = useState(false)
  // Opening accumulated depreciation for an asset that arrives partly
  // depreciated from a previous system. Registered only, never posted. With
  // K3 components the server splits it over components that state none.
  const [openingAmount, setOpeningAmount] = useState('')
  const [openingDate, setOpeningDate] = useState('')
  // The opening block concerns an asset that arrives partly depreciated: a
  // move from another register, a fusion or an omklassificering. Otherwise
  // it waits behind a disclosure; a value in either field keeps it open, so
  // nothing entered is ever hidden.
  const [openingExpanded, setOpeningExpanded] = useState(false)
  const openingOpen =
    openingExpanded || takenOver || openingAmount !== '' || openingDate !== ''
  // K3 component depreciation (17.4): the section is opt-in.
  const [useComponents, setUseComponents] = useState(false)
  const [componentDrafts, setComponentDrafts] = useState<ComponentDraft[]>([])
  // Kept between entries like the category: a register moved from another
  // system often puts several assets on the same accounts in a row.
  const [accounts, setAccounts] = useState<AssetAccountDraft>(EMPTY_ASSET_ACCOUNTS)
  const accountIssueMessage = useAssetAccountIssueMessage()
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Building and vehicle identification (Bolaget rollout only).
  const tIdentification = useTranslations('bolaget_commitments.asset')
  const identification = useAssetIdentification(category)
  const [identificationValue, setIdentificationValue] = useState(identificationFrom())

  const handleCategoryChange = (next: AssetCategory) => {
    setCategory(next)
    const option = CATEGORY_OPTIONS.find((o) => o.value === next)
    if (option) setUsefulLifeYears(option.defaultYears.toString())
    // Another category has other windows: its fields start from its defaults.
    setAccounts(EMPTY_ASSET_ACCOUNTS)
  }
  // Own development under K3 has its own pair (1010/1019/7810, set by the
  // server from the flag): no account is chosen beside it, so the flag is
  // never silently undone by an account outside 101x.
  const ownDevelopmentPair = category === 'immaterial' && isK3 && internallyGenerated
  const isLand = category === 'land'
  const optionLabel = (option: { value: AssetCategory; label: string }) =>
    option.value === 'land'
      ? t('category_land')
      : option.value === 'leasehold_improvement'
        ? t('category_leasehold_improvement')
        : option.label

  const parsedAcquisitionCost = parseFloat(acquisitionCost)
  const parsedOpeningAmount = openingAmount.trim() === '' ? 0 : parseFloat(openingAmount)
  const remainingAfterOpening =
    Number.isFinite(parsedAcquisitionCost) &&
    Number.isFinite(parsedOpeningAmount) &&
    parsedOpeningAmount > 0
      ? roundOre(parsedAcquisitionCost - parsedOpeningAmount)
      : null

  const toggleUseComponents = (next: boolean) => {
    setUseComponents(next)
    if (next && componentDrafts.length === 0) {
      setComponentDrafts([newComponentDraft()])
    }
  }

  const handleSubmit = async () => {
    setError(null)
    const cost = parseFloat(acquisitionCost)
    // Mark has no useful life: 0 months, never depreciated.
    const months = isLand ? 0 : takenOver ? Number(remainingLifeMonths) : parseInt(usefulLifeYears, 10) * 12
    const basicsMissing = !name.trim() || !Number.isFinite(cost) || cost <= 0
    // The remaining life is at most the 600 months its field allows.
    const lifeMissing = !isLand && (!Number.isInteger(months) || months <= 0 || (takenOver && months > 600))
    if (basicsMissing || lifeMissing) {
      setError(
        !basicsMissing && takenOver ? t('remaining_life.error') : 'Fyll i namn, anskaffningsvärde och avskrivningstid.',
      )
      return
    }
    const chosenAccounts = ownDevelopmentPair ? EMPTY_ASSET_ACCOUNTS : accounts
    const accountIssues = typedAssetAccountIssues(category, chosenAccounts)
    if (accountIssues.length > 0) {
      setError(accountIssueMessage(accountIssues[0]))
      return
    }
    // A depreciated asset takes its asset account and its accumulated
    // depreciation account together: one picked alone is paired with the
    // category default of the other, which can sit in another post of the
    // balance sheet (1216 Arbetsfordon with 1229). Land is not depreciated.
    if (!isLand && Boolean(chosenAccounts.asset) !== Boolean(chosenAccounts.accumulated)) {
      setError(t('accounts.error_pair'))
      return
    }
    // K3 components: only when both the framework permits (gate at API)
    // and the user opted into the section.
    let componentsPayload: K3Component[] | null = null
    if (useComponents && isK3 && !isLand) {
      if (componentDrafts.length === 0) {
        setError(t('components.error_none'))
        return
      }
      const parsed = parseComponentDrafts(componentDrafts, t)
      if (parsed.error !== null) {
        setError(parsed.error)
        return
      }
      if (Math.abs(componentDraftsTotal(componentDrafts) - roundOre(cost)) > 0.005) {
        setError(t('components.mismatch', { amount: formatCurrency(cost) }))
        return
      }
      componentsPayload = parsed.components
    }

    const opening = isLand || openingAmount.trim() === '' ? 0 : parseFloat(openingAmount)
    const openingIssues = validateOpeningDepreciation({
      acquisition_cost: cost,
      acquisition_date: acquisitionDate,
      opening_accumulated_depreciation: Number.isFinite(opening) ? opening : -1,
      opening_depreciation_date: openingDate || null,
      k3_components: componentsPayload,
    })
    if (openingIssues.length > 0) {
      setError(t(`opening.error_${openingIssues[0].kind}`))
      return
    }

    const identificationChanges = identification.available
      ? identificationPayload(category, identificationValue, identificationFrom())
      : null
    if (identificationChanges === 'invalid') {
      setError(tIdentification('taxeringsvarde_invalid'))
      return
    }

    setSubmitting(true)
    try {
      const res = await fetch('/api/assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          category,
          acquisition_date: acquisitionDate,
          ...(acquisitionType !== 'purchase' ? { acquisition_type: acquisitionType } : {}),
          acquisition_cost: cost,
          useful_life_months: months,
          ...(!isLand && startDate ? { depreciation_start_date: startDate } : {}),
          ...(category === 'immaterial' && isK3 && internallyGenerated ? { internally_generated: true } : {}),
          ...(componentsPayload !== null ? { k3_components: componentsPayload } : {}),
          ...(chosenAccounts.asset ? { bas_asset_account: chosenAccounts.asset } : {}),
          ...(chosenAccounts.accumulated ? { bas_accumulated_account: chosenAccounts.accumulated } : {}),
          ...(chosenAccounts.expense ? { bas_expense_account: chosenAccounts.expense } : {}),
          ...(opening > 0
            ? {
                opening_accumulated_depreciation: roundOre(opening),
                opening_depreciation_date: openingDate,
              }
            : {}),
        }),
      })
      const body = await res.json()
      if (!res.ok) {
        setError(getUserErrorMessage(body?.error) ?? 'Kunde inte spara tillgången')
        return
      }
      if (identificationChanges && body?.data?.id) {
        const saved = await saveAssetIdentification(body.data.id, identificationChanges)
        if (!saved.ok) {
          toast({
            title: tIdentification('save_failed'),
            description: getUserErrorMessage(saved.body),
            variant: 'destructive',
          })
        }
      }
      toast({ title: 'Tillgång sparad', description: name.trim() })
      setIdentificationValue(identificationFrom())
      // Reset form for next entry
      setName('')
      setAcquisitionCost('')
      setAcquisitionType('purchase')
      setRemainingLifeMonths('')
      setOpeningAmount('')
      setOpeningDate('')
      setStartDate('')
      setInternallyGenerated(false)
      setOpeningExpanded(false)
      setUseComponents(false)
      setComponentDrafts([])
      onCreated()
    } catch (err) {
      setError(err instanceof Error ? getUserErrorMessage(err) : 'Okänt fel')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={isK3 ? 'sm:max-w-2xl' : 'sm:max-w-md'}>
        <DialogHeader>
          <DialogTitle>Ny anläggningstillgång</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="asset-name">Namn</Label>
            <Input
              id="asset-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="t.ex. MacBook Pro 14"
              autoFocus
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="asset-category">Kategori</Label>
            <Select value={category} onValueChange={(v) => handleCategoryChange(v as AssetCategory)}>
              <SelectTrigger id="asset-category">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CATEGORY_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {optionLabel(o)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {category === 'leasehold_improvement' && (
              <p className="text-xs text-muted-foreground">{t('leasehold_improvement_hint')}</p>
            )}
            {category === 'immaterial' && !isK3 && (
              <p className="text-xs text-muted-foreground">
                Bokförs som förvärvad immateriell tillgång (konto 1090). Egenupparbetad
                utveckling får inte aktiveras enligt K2 (BFNAR 2016:10 punkt 10.4): det kräver K3.
              </p>
            )}
            {category === 'immaterial' && isK3 && (
              <label className="flex items-start gap-2 text-xs text-muted-foreground">
                <Checkbox
                  checked={internallyGenerated}
                  onCheckedChange={(checked) => {
                    setInternallyGenerated(checked === true)
                    if (checked === true) setAccounts(EMPTY_ASSET_ACCOUNTS)
                  }}
                  className="mt-0.5"
                />
                <span>{t('own_development')}</span>
              </label>
            )}
          </div>
          <AssetIdentificationFields
            category={category}
            value={identificationValue}
            onChange={setIdentificationValue}
            available={identification.available}
            benefits={identification.benefits}
            idPrefix="asset"
          />
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="asset-date">Anskaffat</Label>
              <Input
                id="asset-date"
                type="date"
                value={acquisitionDate}
                onChange={(e) => setAcquisitionDate(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <Label htmlFor="asset-cost">Anskaffningsvärde (kr)</Label>
                <HelpPopover>{t('register_help')}</HelpPopover>
              </div>
              <Input
                id="asset-cost"
                type="number"
                step="1"
                min="0"
                value={acquisitionCost}
                onChange={(e) => setAcquisitionCost(e.target.value)}
                placeholder="t.ex. 25000"
                className="tabular-nums"
              />
            </div>
          </div>
          <AssetAcquisitionTypeField id="asset-acquisition-type" value={acquisitionType} onChange={setAcquisitionType} />
          {isLand ? (
            <p className="text-xs text-muted-foreground">{t('land_hint')}</p>
          ) : (
          <div className="grid grid-cols-2 items-end gap-4">
          {takenOver ? (
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Label htmlFor="asset-remaining-life">{t('remaining_life.label')}</Label>
              <HelpPopover>{t('remaining_life.help')}</HelpPopover>
            </div>
            <Input
              id="asset-remaining-life"
              type="number"
              min="1"
              max="600"
              step="1"
              value={remainingLifeMonths}
              onChange={(e) => setRemainingLifeMonths(e.target.value)}
              className="tabular-nums"
            />
          </div>
          ) : (
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Label htmlFor="asset-life">Avskrivningstid (år)</Label>
              <HelpPopover>{t('life_help')}</HelpPopover>
            </div>
            <Input
              id="asset-life"
              type="number"
              min="1"
              max="50"
              step="1"
              value={usefulLifeYears}
              onChange={(e) => setUsefulLifeYears(e.target.value)}
              className="tabular-nums"
            />
          </div>
          )}
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Label htmlFor="asset-start">{t('start.label')}</Label>
              <HelpPopover>{t('start.help')}</HelpPopover>
            </div>
            <Input
              id="asset-start"
              type="date"
              min={acquisitionDate}
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="tabular-nums"
            />
          </div>
          </div>
          )}
          {isLand ? null : !openingOpen ? (
            <button
              type="button"
              onClick={() => setOpeningExpanded(true)}
              aria-expanded={false}
              className="inline-flex items-center gap-2 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
            >
              <ChevronRightIcon className="h-3.5 w-3.5" aria-hidden="true" />
              {t('opening.disclosure')}
            </button>
          ) : (
            <div className="space-y-3 rounded-lg p-4 bg-control shadow-raised">
              <div className="flex items-center gap-2">
                <p className="text-sm font-medium">
                  {t(takenOver ? 'opening.title_taken_over' : 'opening.title')}
                </p>
                <HelpPopover>{t(takenOver ? 'opening.hint_taken_over' : 'opening.hint')}</HelpPopover>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="asset-opening-amount">{t('opening.amount_label')}</Label>
                  <Input
                    id="asset-opening-amount"
                    type="number"
                    step="0.01"
                    min="0"
                    value={openingAmount}
                    onChange={(e) => setOpeningAmount(e.target.value)}
                    placeholder="0"
                    className="tabular-nums"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="asset-opening-date">{t('opening.date_label')}</Label>
                  <Input
                    id="asset-opening-date"
                    type="date"
                    value={openingDate}
                    onChange={(e) => setOpeningDate(e.target.value)}
                    className="tabular-nums"
                  />
                </div>
              </div>
              {remainingAfterOpening !== null && (
                <p className="text-xs tabular-nums text-foreground">
                  {t('opening.remaining', { amount: formatCurrency(remainingAfterOpening) })}
                </p>
              )}
            </div>
          )}
          {!ownDevelopmentPair && (
            <AssetAccountFields
              category={category}
              value={accounts}
              onChange={setAccounts}
              baseline={EMPTY_ASSET_ACCOUNTS}
              resetTo={EMPTY_ASSET_ACCOUNTS}
              resetLabel={t('accounts.use_defaults')}
              ownDevelopment={false}
              idPrefix="asset"
            />
          )}
          {isK3 && !isLand && (
            <div className="space-y-3 rounded-lg p-4 bg-control shadow-raised">
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <Label className="text-sm font-medium text-muted-foreground">
                    {t('components.title')}
                  </Label>
                  <p className="text-xs text-muted-foreground">{t('components.hint')}</p>
                </div>
                <Button
                  type="button"
                  variant={useComponents ? 'default' : 'outline'}
                  onClick={() => toggleUseComponents(!useComponents)}
                >
                  {useComponents ? t('components.on') : t('components.off')}
                </Button>
              </div>

              {useComponents && (
                <AssetComponentsEditor
                  drafts={componentDrafts}
                  onChange={setComponentDrafts}
                  targetCost={Number.isFinite(parsedAcquisitionCost) ? parsedAcquisitionCost : null}
                />
              )}
            </div>
          )}
          {error && (
            <div className="bg-destructive/8 rounded-lg p-3 text-sm text-destructive">
              {error}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Avbryt
          </Button>
          <Button onClick={handleSubmit} loading={submitting}>
            {submitting ? (
              'Sparar…'
            ) : (
              'Spara'
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
