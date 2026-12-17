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
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { LockClosedIcon, TrashIcon } from '@/components/icons'
import { useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { roundOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import { validateOpeningDepreciation } from '@/lib/bokslut/assets/opening-depreciation'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import type { Asset, AssetAcquisitionType, AssetCategory, AssetComponent } from '@/types'
import {
  AssetComponentsEditor,
  componentDraftsTotal,
  draftsFromComponents,
  newComponentDraft,
  parseComponentDrafts,
  type ComponentDraft,
} from './AssetComponentsEditor'
import { ReplaceComponentDialog } from './ReplaceComponentDialog'
import { ImpairAssetDialog } from './ImpairAssetDialog'
import { TaxPlanSection } from './TaxPlanSection'
import { HelpPopover } from '@/components/ui/help-popover'
import { netWrittenDown } from '@/lib/bokslut/assets/value-adjustments'
import { takesTaxPlan } from '@/lib/bokslut/assets/building-tax'
import {
  AssetIdentificationFields,
  identificationFrom,
  identificationPayload,
  saveAssetIdentification,
  useAssetIdentification,
} from './AssetIdentificationFields'
import { AssetAcquisitionTypeField } from './AssetAcquisitionTypeField'
import { arrivesDepreciated, assetAcquisitionType } from '@/lib/bokslut/assets/acquisition-type'
import {
  ASSET_ACCOUNT_FIELDS,
  isOwnDevelopmentAccount,
  typedAssetAccountIssues,
  type AssetAccountField,
} from '@/lib/bokslut/assets/asset-account-ranges'
import {
  AssetAccountFields,
  EMPTY_ASSET_ACCOUNTS,
  useAssetAccountIssueMessage,
  type AssetAccountDraft,
} from './AssetAccountFields'

/** The list route annotates each asset with whether any depreciation has been
 *  posted against it. When true, the acquisition-basis fields are locked. */
type EditableAsset = Asset & { has_posted_depreciation?: boolean; deletable?: boolean }

interface EditAssetDialogProps {
  asset: EditableAsset
  open: boolean
  onOpenChange: (open: boolean) => void
  onSaved: () => void
  /** Offered by the page only when the row never reached the books
   *  (deletable). The page owns the confirm and the DELETE call. */
  onDelete?: () => void
}

// Same category labels as CreateAssetDialog.
const CATEGORY_OPTIONS: { value: AssetCategory; label: string }[] = [
  { value: 'computer', label: 'Dator / IT-utrustning' },
  { value: 'equipment', label: 'Inventarier' },
  { value: 'machinery', label: 'Maskiner' },
  { value: 'vehicle', label: 'Fordon' },
  { value: 'building', label: 'Byggnad' },
  { value: 'leasehold_improvement', label: '' },
  { value: 'land', label: '' },
  { value: 'land_improvement', label: 'Markanläggning' },
  { value: 'immaterial', label: 'Immateriell tillgång' },
  { value: 'other_tangible', label: 'Övrig materiell tillgång' },
]

export function EditAssetDialog({
  asset,
  open,
  onOpenChange,
  onSaved,
  onDelete,
}: EditAssetDialogProps) {
  const t = useTranslations('assets')
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const companyCtx = useCompanyOptional()
  const isK3 = companyCtx?.company?.accounting_framework === 'k3'
  // Once depreciation has been booked, acquisition date/cost/category are
  // locked: a real change has to go through storno. The server enforces the
  // same rule (ASSET_CORRECTION_BLOCKED); this just makes it visible up front.
  const basisLocked = asset.has_posted_depreciation === true

  // K3 components (17.4): an asset that has them is edited through them; its
  // cost, salvage value and opening are their sums.
  const registered = asset.components ?? []
  const hasComponents = registered.some((component) => component.derecognised_at === null)
  const replaced = registered.filter((component) => component.derecognised_at !== null)
  const [useComponents, setUseComponents] = useState(hasComponents)
  const [componentDrafts, setComponentDrafts] = useState<ComponentDraft[]>(() =>
    draftsFromComponents(registered, basisLocked),
  )
  const [componentsTouched, setComponentsTouched] = useState(false)
  const [replacing, setReplacing] = useState<AssetComponent | null>(null)

  const [name, setName] = useState(asset.name)
  const [category, setCategory] = useState<AssetCategory>(asset.category)
  const [acquisitionDate, setAcquisitionDate] = useState(asset.acquisition_date)
  const [acquisitionCost, setAcquisitionCost] = useState(String(asset.acquisition_cost))
  const [acquisitionType, setAcquisitionType] = useState<AssetAcquisitionType>(assetAcquisitionType(asset))
  const [usefulLifeYears, setUsefulLifeYears] = useState(
    String(Math.round(asset.useful_life_months / 12)),
  )
  // An asset taken over in a fusion or an omklassificering states what
  // remains of its life from the day it came in, in months (create dialog).
  // An asset that becomes a taken-over one here must state it: the stored
  // life was entered as the full one.
  const storedTakenOver = arrivesDepreciated(assetAcquisitionType(asset))
  const [remainingLifeMonths, setRemainingLifeMonths] = useState(storedTakenOver ? String(asset.useful_life_months) : '')
  const takenOver = arrivesDepreciated(acquisitionType)
  // The life is sent only when its field was changed: a stored life that is
  // not whole years would otherwise be rounded by a save of anything else.
  const [lifeTouched, setLifeTouched] = useState(false)
  const storedOpeningAmount = roundOre(Number(asset.opening_accumulated_depreciation ?? 0) || 0)
  const storedOpeningDate = asset.opening_depreciation_date ?? ''
  const [openingAmount, setOpeningAmount] = useState(
    storedOpeningAmount > 0 ? String(storedOpeningAmount) : '',
  )
  const [openingDate, setOpeningDate] = useState(storedOpeningDate)
  const storedStartDate = asset.depreciation_start_date ?? ''
  const [startDate, setStartDate] = useState(storedStartDate)
  const [impairing, setImpairing] = useState(false)
  // K3 18.7: an intangible the user marks as the company's own development;
  // the fond för utvecklingsutgifter follows only marked assets. The server
  // keeps the mark to 1010-1019 and says so for any other account.
  const canMarkOwnDevelopment = asset.category === 'immaterial' || asset.own_development === true
  const [ownDevelopment, setOwnDevelopment] = useState(asset.own_development === true)
  const isLand = category === 'land'
  const writtenDown = netWrittenDown(asset)
  const optionLabel = (option: { value: AssetCategory; label: string }) =>
    option.value === 'land'
      ? t('category_land')
      : option.value === 'leasehold_improvement'
        ? t('category_leasehold_improvement')
        : option.label
  // The accounts are not part of the depreciation basis, but moving them once
  // the register has booked on them (avskrivning, a replaced component's
  // voucher, disposal) would leave those vouchers on the old accounts and the
  // register on the new. A category change moves them too (the server
  // realigns), so it locks with them.
  const accountsLocked = basisLocked || replaced.length > 0 || asset.disposed_at !== null
  const storedAccounts: AssetAccountDraft = {
    asset: asset.bas_asset_account,
    accumulated: asset.bas_accumulated_account,
    expense: asset.bas_expense_account,
  }
  const [accounts, setAccounts] = useState<AssetAccountDraft>(storedAccounts)
  const accountIssueMessage = useAssetAccountIssueMessage()
  // A new category starts from its own defaults (the server realigns the
  // accounts when none is sent); back on the stored category, its accounts.
  const changeCategory = (next: AssetCategory) => {
    setCategory(next)
    setAccounts(next === asset.category ? storedAccounts : EMPTY_ASSET_ACCOUNTS)
    // Another category's defaults are not group 101, where the mark lives.
    setOwnDevelopment(next === asset.category ? asset.own_development === true : false)
  }
  // The server ties the own-development mark to group 101: an asset account
  // moved into it marks the asset and one moved out of it ends the mark. The
  // box shows that before the save; the stored account brings the stored mark.
  const changeAccounts = (next: AssetAccountDraft) => {
    if (canMarkOwnDevelopment && next.asset !== accounts.asset) {
      const finalAsset = next.asset || (category === asset.category ? storedAccounts.asset : '')
      if (finalAsset) {
        setOwnDevelopment(
          finalAsset === storedAccounts.asset ? asset.own_development === true : isOwnDevelopmentAccount(finalAsset),
        )
      }
    }
    setAccounts(next)
  }
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Building and vehicle identification (Bolaget rollout only): saved
  // beside the asset, never part of the depreciation basis, so never locked.
  const tIdentification = useTranslations('bolaget_commitments.asset')
  const identification = useAssetIdentification(category)
  const [identificationValue, setIdentificationValue] = useState(identificationFrom(asset))

  const parsedCost = parseFloat(acquisitionCost)
  const parsedOpening = openingAmount.trim() === '' ? 0 : parseFloat(openingAmount)
  const remainingAfterOpening =
    Number.isFinite(parsedCost) && Number.isFinite(parsedOpening) && parsedOpening > 0
      ? roundOre(parsedCost - parsedOpening)
      : null

  const changeComponents = (drafts: ComponentDraft[]) => {
    setComponentDrafts(drafts)
    setComponentsTouched(true)
  }
  const toggleComponents = (next: boolean) => {
    setUseComponents(next)
    setComponentsTouched(true)
    if (next && componentDrafts.length === 0) setComponentDrafts([newComponentDraft()])
  }

  const handleSubmit = async () => {
    setError(null)
    const trimmedName = name.trim()
    if (!trimmedName) {
      setError('Namnet får inte vara tomt.')
      return
    }

    // Send only what actually changed. This keeps a name-only edit on a
    // depreciated asset from tripping the acquisition-basis guard, and avoids
    // clobbering a useful_life_months value that isn't a clean multiple of 12.
    const patch: Record<string, unknown> = {}

    if (trimmedName !== asset.name) patch.name = trimmedName
    // Not part of the depreciation basis: editable whatever has been posted.
    if (acquisitionType !== assetAcquisitionType(asset)) patch.acquisition_type = acquisitionType
    if (canMarkOwnDevelopment && ownDevelopment !== (asset.own_development === true)) {
      patch.own_development = ownDevelopment
    }

    if (useComponents) {
      if (!basisLocked) {
        if (category !== asset.category) patch.category = category
        if (acquisitionDate !== asset.acquisition_date) patch.acquisition_date = acquisitionDate
      }
      if (componentsTouched) {
        const parsed = parseComponentDrafts(componentDrafts, t)
        if (parsed.error !== null) {
          setError(parsed.error)
          return
        }
        // An asset getting its first components keeps the cost on the books.
        if (!hasComponents && Math.abs(componentDraftsTotal(componentDrafts) - roundOre(Number(asset.acquisition_cost))) > 0.005) {
          setError(t('components.mismatch', { amount: formatCurrency(Number(asset.acquisition_cost)) }))
          return
        }
        patch.k3_components = parsed.components
      }
    } else {
      if (componentsTouched && hasComponents) patch.k3_components = null
      if (!basisLocked) {
        if (category !== asset.category) patch.category = category
        if (acquisitionDate !== asset.acquisition_date) patch.acquisition_date = acquisitionDate
        const cost = parseFloat(acquisitionCost)
        if (!Number.isFinite(cost) || cost <= 0) {
          setError('Anskaffningsvärdet måste vara större än 0.')
          return
        }
        if (cost !== Number(asset.acquisition_cost)) patch.acquisition_cost = cost

        // The start date (K3 17.18) is part of the basis too.
        if (!isLand && (startDate || null) !== (storedStartDate || null)) {
          patch.depreciation_start_date = startDate || null
        }

        // Opening accumulated depreciation: part of the depreciation basis, so
        // it locks together with date/cost/category. Judged against the values
        // the row will end up with; the server repeats the check.
        const opening = isLand || openingAmount.trim() === '' ? 0 : parseFloat(openingAmount)
        const issues = validateOpeningDepreciation({
          acquisition_cost: cost,
          acquisition_date: acquisitionDate,
          salvage_value: Number(asset.salvage_value ?? 0),
          opening_accumulated_depreciation: Number.isFinite(opening) ? opening : -1,
          opening_depreciation_date: openingDate || null,
        })
        if (issues.length > 0) {
          setError(t(`opening.error_${issues[0].kind}`))
          return
        }
        const nextOpening = roundOre(opening)
        const nextOpeningDate = nextOpening > 0 ? openingDate : null
        if (
          nextOpening !== storedOpeningAmount ||
          (nextOpeningDate ?? '') !== (storedOpeningDate || '')
        ) {
          patch.opening_accumulated_depreciation = nextOpening
          patch.opening_depreciation_date = nextOpeningDate
        }
      }

      // Mark has no useful life: the server keeps it at 0 months.
      if (!isLand && (lifeTouched || (takenOver && !storedTakenOver))) {
        const months = takenOver ? Number(remainingLifeMonths) : parseInt(usefulLifeYears, 10) * 12
        if (!Number.isInteger(months) || months <= 0 || (takenOver && months > 600)) {
          setError(takenOver ? t('remaining_life.error') : 'Ange en avskrivningstid (minst 1 år).')
          return
        }
        if (months !== asset.useful_life_months) patch.useful_life_months = months
      }
    }

    if (!accountsLocked) {
      // With a new category an account is either chosen for all three or for
      // none (the new category's defaults): one left empty would keep a stored
      // account the new category may not take. Otherwise an empty field keeps
      // the stored account, and only a changed one is sent.
      const categoryChanged = category !== asset.category
      const chosen = ASSET_ACCOUNT_FIELDS.filter((field) => accounts[field] !== '')
      if (categoryChanged && chosen.length > 0 && chosen.length < ASSET_ACCOUNT_FIELDS.length) {
        setError(t('accounts.error_partial'))
        return
      }
      const sent: Partial<Record<AssetAccountField, string>> = {}
      for (const field of chosen) {
        if (categoryChanged || accounts[field] !== storedAccounts[field]) sent[field] = accounts[field]
      }
      // The API's rule on what is sent; when an account is sent, the pair
      // judged as the row ends up, as updateAsset() does (a row stored with
      // one account for both stays editable while its accounts are left alone).
      const issues = [
        ...typedAssetAccountIssues(category, sent).filter((issue) => issue.kind === 'range'),
        ...(Object.keys(sent).length === 0
          ? []
          : typedAssetAccountIssues(category, {
              asset: sent.asset ?? (categoryChanged ? undefined : storedAccounts.asset),
              accumulated: sent.accumulated ?? (categoryChanged ? undefined : storedAccounts.accumulated),
            }).filter((issue) => issue.kind === 'same')),
      ]
      if (issues.length > 0) {
        setError(accountIssueMessage(issues[0]))
        return
      }
      for (const [field, account] of Object.entries(sent)) patch[`bas_${field}_account`] = account
    }

    const identificationChanges = identification.available
      ? identificationPayload(category, identificationValue, identificationFrom(asset))
      : null
    if (identificationChanges === 'invalid') {
      setError(tIdentification('taxeringsvarde_invalid'))
      return
    }

    if (Object.keys(patch).length === 0 && !identificationChanges) {
      toast({ title: 'Inga ändringar', description: 'Inget att spara.' })
      onOpenChange(false)
      return
    }

    setSubmitting(true)
    try {
      if (Object.keys(patch).length > 0) {
        const res = await fetch(`/api/assets/${asset.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        })
        const body = await res.json()
        if (!res.ok) {
          setError(getErrorMessage(body?.error ?? body) || 'Kunde inte spara ändringen.')
          return
        }
      }
      if (identificationChanges) {
        const saved = await saveAssetIdentification(asset.id, identificationChanges)
        if (!saved.ok) {
          setError(getErrorMessage(saved.body) || tIdentification('save_failed'))
          return
        }
      }
      toast({ title: 'Tillgång uppdaterad', description: trimmedName })
      onSaved()
    } catch (err) {
      setError(getErrorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={isK3 || hasComponents ? 'sm:max-w-2xl' : 'sm:max-w-md'}>
        <DialogHeader>
          <DialogTitle>Ändra anläggningstillgång</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="edit-asset-name">Namn</Label>
            <Input
              id="edit-asset-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="edit-asset-category">Kategori</Label>
            <Select
              value={category}
              onValueChange={(v) => changeCategory(v as AssetCategory)}
              disabled={accountsLocked}
            >
              <SelectTrigger id="edit-asset-category">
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
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="edit-asset-date">Anskaffat</Label>
              <Input
                id="edit-asset-date"
                type="date"
                value={acquisitionDate}
                onChange={(e) => setAcquisitionDate(e.target.value)}
                disabled={basisLocked}
                className="tabular-nums"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="edit-asset-cost">Anskaffningsvärde (kr)</Label>
              <Input
                id="edit-asset-cost"
                type="number"
                step="1"
                min="0"
                value={useComponents ? String(componentDraftsTotal(componentDrafts)) : acquisitionCost}
                onChange={(e) => setAcquisitionCost(e.target.value)}
                disabled={basisLocked || useComponents}
                className="tabular-nums"
              />
            </div>
          </div>

          <AssetAcquisitionTypeField
            id="edit-asset-acquisition-type"
            value={acquisitionType}
            onChange={setAcquisitionType}
            disabled={!canWrite}
          />

          <AssetIdentificationFields
            category={category}
            value={identificationValue}
            onChange={setIdentificationValue}
            available={identification.available}
            benefits={identification.benefits}
            idPrefix="edit-asset"
            disabled={!canWrite}
          />

          {basisLocked && (
            <div className="flex items-start gap-2 rounded-lg p-3 text-xs text-muted-foreground bg-control shadow-raised">
              <LockClosedIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                Anskaffningsdatum, anskaffningsvärde och kategori är låsta eftersom avskrivningar
                redan har bokförts. Återför avskrivningen (storno) eller använd avyttring för att
                ändra grunduppgifterna. Namn och avskrivningstid kan fortfarande justeras.
              </span>
            </div>
          )}

          {isK3 && canMarkOwnDevelopment && (
            <label className="flex items-start gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={ownDevelopment}
                onCheckedChange={(checked) => setOwnDevelopment(checked === true)}
                disabled={!canWrite}
                className="mt-0.5"
              />
              <span>{t('own_development_mark')}</span>
            </label>
          )}

          {(isK3 || hasComponents) && (
            <div className="space-y-3 rounded-lg p-4 bg-control shadow-raised">
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <p className="text-sm font-medium">{t('components.title')}</p>
                  <p className="text-xs text-muted-foreground">
                    {basisLocked && useComponents ? t('components.locked_hint') : t('components.hint')}
                  </p>
                </div>
                {!hasComponents && !basisLocked && (
                  <Button
                    type="button"
                    variant={useComponents ? 'default' : 'outline'}
                    onClick={() => toggleComponents(!useComponents)}
                  >
                    {useComponents ? t('components.on') : t('components.off')}
                  </Button>
                )}
              </div>
              {useComponents && (
                <AssetComponentsEditor
                  drafts={componentDrafts}
                  onChange={changeComponents}
                  targetCost={hasComponents ? null : Number(asset.acquisition_cost)}
                  onReplace={
                    hasComponents && canWrite
                      ? (componentId) => setReplacing(registered.find((c) => c.id === componentId) ?? null)
                      : undefined
                  }
                  disabled={!canWrite}
                />
              )}
              {replaced.length > 0 && (
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">{t('components.replaced_title')}</p>
                  {replaced.map((component) => (
                    <p key={component.id} className="text-xs tabular-nums text-muted-foreground">
                      {t('components.replaced_row', {
                        name: component.name,
                        date: component.derecognised_at ?? '',
                        cost: formatCurrency(Number(component.cost)),
                      })}
                    </p>
                  ))}
                </div>
              )}
            </div>
          )}

          {!useComponents && !isLand && (
          <div className="space-y-3 rounded-lg p-4 bg-control shadow-raised">
            <p className="text-sm font-medium">
              {t(takenOver ? 'opening.title_taken_over' : 'opening.title')}
            </p>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="edit-asset-opening-amount">{t('opening.amount_label')}</Label>
                <Input
                  id="edit-asset-opening-amount"
                  type="number"
                  step="0.01"
                  min="0"
                  value={openingAmount}
                  onChange={(e) => setOpeningAmount(e.target.value)}
                  disabled={basisLocked}
                  placeholder="0"
                  className="tabular-nums"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="edit-asset-opening-date">{t('opening.date_label')}</Label>
                <Input
                  id="edit-asset-opening-date"
                  type="date"
                  value={openingDate}
                  onChange={(e) => setOpeningDate(e.target.value)}
                  disabled={basisLocked}
                  className="tabular-nums"
                />
              </div>
            </div>
            {remainingAfterOpening !== null && (
              <p className="text-xs tabular-nums text-foreground">
                {t('opening.remaining', { amount: formatCurrency(remainingAfterOpening) })}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              {basisLocked ? t('opening.locked') : t(takenOver ? 'opening.hint_taken_over' : 'opening.hint')}
            </p>
          </div>
          )}

          {isLand && <p className="text-xs text-muted-foreground">{t('land_hint')}</p>}

          {!useComponents && !isLand && (
          <div className="grid grid-cols-2 items-end gap-4">
          {takenOver ? (
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Label htmlFor="edit-asset-remaining-life">{t('remaining_life.label')}</Label>
              <HelpPopover>{t('remaining_life.help')}</HelpPopover>
            </div>
            <Input
              id="edit-asset-remaining-life"
              type="number"
              min="1"
              max="600"
              step="1"
              value={remainingLifeMonths}
              onChange={(e) => {
                setRemainingLifeMonths(e.target.value)
                setLifeTouched(true)
              }}
              className="tabular-nums"
            />
          </div>
          ) : (
          <div className="space-y-1.5">
            <Label htmlFor="edit-asset-life">Avskrivningstid (år)</Label>
            <Input
              id="edit-asset-life"
              type="number"
              min="1"
              max="50"
              step="1"
              value={usefulLifeYears}
              onChange={(e) => {
                setUsefulLifeYears(e.target.value)
                setLifeTouched(true)
              }}
              className="tabular-nums"
            />
          </div>
          )}
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Label htmlFor="edit-asset-start">{t('start.label')}</Label>
              <HelpPopover>{t('start.help')}</HelpPopover>
            </div>
            <Input
              id="edit-asset-start"
              type="date"
              min={acquisitionDate}
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              disabled={basisLocked}
              className="tabular-nums"
            />
          </div>
          </div>
          )}

          <AssetAccountFields
            category={category}
            value={accounts}
            onChange={changeAccounts}
            baseline={storedAccounts}
            placeholders={category === asset.category ? storedAccounts : undefined}
            resetTo={category === asset.category ? storedAccounts : EMPTY_ASSET_ACCOUNTS}
            resetLabel={t(category === asset.category ? 'accounts.undo' : 'accounts.use_defaults')}
            ownDevelopment={isK3}
            disclosure={t('accounts.disclosure_edit', {
              accounts: ASSET_ACCOUNT_FIELDS.map((field) => storedAccounts[field]).join(' · '),
            })}
            locked={accountsLocked}
            idPrefix="edit-asset"
          />

          {!asset.disposed_at && takesTaxPlan(asset.category) && (
            <TaxPlanSection asset={asset} disabled={!canWrite} onSaved={onSaved} />
          )}

          {!asset.disposed_at && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg p-4 bg-control shadow-raised">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <p className="text-sm font-medium">{t('impairment.title')}</p>
                  <HelpPopover>{t('impairment.hint')}</HelpPopover>
                </div>
                {writtenDown > 0 && (
                  <p className="text-xs tabular-nums text-muted-foreground">
                    {t('impairment.outstanding', { amount: formatCurrency(writtenDown) })}
                  </p>
                )}
              </div>
              <Button type="button" variant="outline" onClick={() => setImpairing(true)} disabled={!canWrite}>
                {t('impairment.open')}
              </Button>
            </div>
          )}

          {error && (
            <div className="bg-destructive/8 rounded-lg p-3 text-sm text-destructive">
              {error}
            </div>
          )}
        </div>
        <DialogFooter className="sm:justify-between">
          {/* "Ta bort" sits apart from Avbryt/Spara: it is the exit for a row
              that never reached the books, the only case the page passes it. */}
          {onDelete && canWrite ? (
            <Button
              type="button"
              variant="ghost"
              className="text-destructive hover:text-destructive sm:mr-auto"
              onClick={onDelete}
              disabled={submitting}
            >
              <TrashIcon className="h-4 w-4" />
              {t('action_delete')}
            </Button>
          ) : (
            <span className="hidden sm:block" />
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
              Avbryt
            </Button>
            <Button
              onClick={handleSubmit}
              disabled={!canWrite}
              loading={submitting}
              title={
                !canWrite ? 'Endast användare med skrivrättigheter kan ändra tillgångar.' : undefined
              }
            >
              {!canWrite && <LockClosedIcon className="h-4 w-4" />}
              {submitting ? (
                'Sparar…'
              ) : (
                'Spara'
              )}
            </Button>
          </div>
        </DialogFooter>
        {impairing && (
          <ImpairAssetDialog
            asset={asset}
            open={impairing}
            onOpenChange={setImpairing}
            onPosted={() => {
              setImpairing(false)
              onSaved()
            }}
          />
        )}
        {replacing && (
          <ReplaceComponentDialog
            assetId={asset.id}
            component={replacing}
            open={replacing !== null}
            onOpenChange={(next) => {
              if (!next) setReplacing(null)
            }}
            onReplaced={() => {
              setReplacing(null)
              onSaved()
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
