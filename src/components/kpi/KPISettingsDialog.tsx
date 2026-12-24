'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  AdjustmentsHorizontalIcon,
  ArrowUturnLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
  DialogClose,
  DialogFooter,
  DialogFailure,
  useDialogFailure,
} from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { KPI_DEFINITIONS, getDefaultPreferences } from '@/lib/reports/kpi-definitions'
import type { KPIPreferences } from '@/types'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'
import { FIELD_CLASS, FIELD_LINE_CLASS } from '@/components/ui/field-classes'
import { cn } from '@/lib/utils'

interface KPISettingsDialogProps {
  preferences: KPIPreferences
  /**
   * Resolves null when the layout was actually stored, or why it was not. The
   * dialog awaits it, so `saving` gets a chance to render, and on a reason
   * stays open, says it in its footer and keeps the draft to retry with.
   */
  onSave: (prefs: KPIPreferences) => Promise<string | null>
  saving: boolean
}

/** The account numbers in a field, whole or not. */
const accountsIn = (text: string) => text.split(/[\s,;]+/).filter(Boolean)

export function KPISettingsDialog({ preferences, onSave, saving }: KPISettingsDialogProps) {
  const t = useTranslations('kpi')
  const tCommon = useTranslations('common')
  const { canWrite, lockedTitle } = useViewerLock()
  const [draft, setDraft] = useState<KPIPreferences>(preferences)
  // The account fields as typed. The draft holds only whole account numbers, and
  // a field that showed those lost every digit but the fourth.
  const [accountText, setAccountText] = useState<Record<string, string>>({})
  const [expandedKpi, setExpandedKpi] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [failure, setFailure] = useDialogFailure(open)

  function handleOpen(isOpen: boolean) {
    // Esc and click-outside must not discard a draft that is mid-save: the save
    // could still fail, and the draft is the only copy of what the user picked.
    // Bounded wait, the request carries a 15s deadline.
    if (!isOpen && saving) return
    if (isOpen) {
      setDraft(preferences)
      setAccountText({})
    }
    setOpen(isOpen)
  }

  function toggleKpi(id: string) {
    setDraft((prev) => {
      const visible = prev.visibleKpis.includes(id)
        ? prev.visibleKpis.filter((k) => k !== id)
        : [...prev.visibleKpis, id]
      return { ...prev, visibleKpis: visible }
    })
  }

  function setAccountOverride(kpiId: string, value: string) {
    setAccountText((prev) => ({ ...prev, [kpiId]: value }))
    const accounts = accountsIn(value).filter((s) => ACCOUNT_NUMBER_RE.test(s))

    setDraft((prev) => ({
      ...prev,
      accountOverrides: {
        ...prev.accountOverrides,
        [kpiId]: accounts,
      },
    }))
  }

  function clearAccountOverride(kpiId: string) {
    setAccountText((prev) => ({ ...prev, [kpiId]: '' }))
    setDraft((prev) => {
      const overrides = { ...prev.accountOverrides }
      delete overrides[kpiId]
      return { ...prev, accountOverrides: overrides }
    })
  }

  function handleReset() {
    setDraft(getDefaultPreferences())
    setAccountText({})
  }

  /**
   * Await the save and close only if it landed.
   *
   * Closing first made the parent's `saving` state unrenderable and, worse, made
   * a failed save look identical to a successful one: the dialog vanished, the
   * grid showed the draft, and the layout was gone on the next page load. On
   * failure this dialog says why in its footer and stays open with the draft
   * intact.
   */
  async function handleSave() {
    // Closes the double-click race before React has re-rendered the disabled
    // button; a second PUT would race the first over the same row.
    if (saving) return
    setFailure(null)
    // Said, not dropped: only whole account numbers are in the draft.
    const incomplete = Object.values(accountText).flatMap(accountsIn).find((s) => !ACCOUNT_NUMBER_RE.test(s))
    if (incomplete) {
      setFailure(t('settings_account_incomplete', { account: incomplete }))
      return
    }
    const reason = await onSave(draft)
    if (reason) setFailure(reason)
    else setOpen(false)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpen}>
      <DialogTrigger asChild>
        {/* Same height as the year picker beside it (review 2026-09-07). */}
        <Button size="toolbar" variant="outline" className="gap-1.5">
          <AdjustmentsHorizontalIcon className="h-4 w-4" />
          {t('customize')}
        </Button>
      </DialogTrigger>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('settings_title')}</DialogTitle>
          <DialogDescription>
            {t('settings_subtitle')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-1 mt-2">
          {KPI_DEFINITIONS.map((def) => {
            const isVisible = draft.visibleKpis.includes(def.id)
            const isExpanded = expandedKpi === def.id
            const hasOverride =
              def.customizableAccounts &&
              draft.accountOverrides[def.id] &&
              draft.accountOverrides[def.id].length > 0
            const overrideValue =
              accountText[def.id] ?? draft.accountOverrides[def.id]?.join(', ') ?? ''

            return (
              <div
                key={def.id}
                className="rounded-lg p-3 bg-control shadow-raised"
              >
                <div className="flex items-center justify-between">
                  <button
                    type="button"
                    className="flex items-center gap-2 text-left flex-1 min-w-0"
                    onClick={() =>
                      setExpandedKpi(isExpanded ? null : def.id)
                    }
                  >
                    {isExpanded ? (
                      <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">
                        {t(`def_${def.id}_label`)}
                        {hasOverride && (
                          <span className="ml-1.5 text-xs text-muted-foreground font-normal">
                            {t('settings_custom_suffix')}
                          </span>
                        )}
                      </p>
                    </div>
                  </button>
                  <Switch
                    checked={isVisible}
                    onCheckedChange={() => toggleKpi(def.id)}
                  />
                </div>

                {isExpanded && (
                  <div className="mt-3 ml-5.5 space-y-2 text-xs text-muted-foreground">
                    <p>{t(`def_${def.id}_description`)}</p>
                    <div>
                      <p className="font-medium text-foreground/80 mb-0.5">
                        {t('settings_formula_label')}
                      </p>
                      <p className="font-mono text-xs bg-muted/50 rounded-sm px-2 py-1">
                        {t(`def_${def.id}_formula`)}
                      </p>
                    </div>
                    <div>
                      <p className="font-medium text-foreground/80 mb-0.5">
                        {t('settings_accounts_label')}
                      </p>
                      <p>{t(`def_${def.id}_accounts`)}</p>
                    </div>

                    {def.customizableAccounts && (
                      <div className="pt-1">
                        <label className="font-medium text-foreground/80 block mb-1">
                          {t('settings_customize_accounts')}
                        </label>
                        <input
                          type="text"
                          value={overrideValue}
                          onChange={(e) =>
                            setAccountOverride(def.id, e.target.value)
                          }
                          placeholder={def.defaultAccounts.join(', ')}
                          className={cn(FIELD_CLASS, FIELD_LINE_CLASS, 'font-mono tabular-nums')}
                        />
                        <p className="mt-1 text-xs text-muted-foreground">
                          {t('settings_account_hint', { example: def.defaultAccounts.slice(0, 3).join(', ') })}
                        </p>
                        {hasOverride && (
                          <button
                            type="button"
                            onClick={() => clearAccountOverride(def.id)}
                            className="mt-1 text-xs text-primary hover:underline"
                          >
                            {t('settings_reset_field')}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
          {/* The month table is a layout flag, not a metric: its own row
              after the KPI list, no expand panel, no account override. */}
          <div className="rounded-lg p-3 bg-control shadow-raised">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium truncate">{t('settings_monthly_table_label')}</p>
                <p className="text-xs text-muted-foreground">
                  {t('settings_monthly_table_description')}
                </p>
              </div>
              <Switch
                checked={draft.showMonthlyTable}
                onCheckedChange={(checked) =>
                  setDraft((prev) => ({ ...prev, showMonthlyTable: checked }))
                }
                aria-label={t('settings_monthly_table_label')}
              />
            </div>
          </div>
        </div>

        <DialogFooter className="flex-row flex-wrap items-center justify-between sm:justify-between">
          <button
            type="button"
            onClick={handleReset}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
          >
            <ArrowUturnLeftIcon className="h-3 w-3" />
            {t('settings_reset_all')}
          </button>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {failure && <DialogFailure className="mr-0">{failure}</DialogFailure>}
            <DialogClose asChild>
              <Button variant="ghost" disabled={saving}>
                {tCommon('cancel')}
              </Button>
            </DialogClose>
            <Button loading={saving} onClick={handleSave} disabled={!canWrite || saving} title={lockedTitle}>
              {saving ? tCommon('saving') : tCommon('save')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
