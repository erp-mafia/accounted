'use client'

import { useState } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { RowFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { Switch } from '@/components/ui/switch'
import {
  SettingsInput,
  SettingsRow,
  SettingsRowNote,
  SettingsTextarea,
} from '@/components/settings/SettingsRows'
import { useToast } from '@/components/ui/use-toast'
import { formatCurrency } from '@/lib/utils'
import { getErrorMessage as getUserErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { parseAmountInput } from '@/lib/money'

interface SalaryOverridePanelProps {
  runId: string
  employeeId: string
  taxWithheld: number
  taxOverride: number | null
  avgifterAmount: number
  avgifterOverride: number | null
  avgifterBasis: number
  avgifterBasisOverride: number | null
  reason: string | null
  onSaved: () => void
  disabled?: boolean
}

// Amount fields are sized by their content, not by the row. ph-no-capture:
// the placeholder is the employee's effective amount, and replay masking
// covers values, not attributes.
const FIELD_CLASS = 'max-w-44 flex-none tabular-nums ph-no-capture'

const num = parseAmountInput

export function SalaryOverridePanel(props: SalaryOverridePanelProps) {
  const t = useTranslations('salary_override')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [expanded, setExpanded] = useState(
    props.taxOverride !== null ||
      props.avgifterOverride !== null ||
      props.avgifterBasisOverride !== null,
  )
  const [taxStr, setTaxStr] = useState(props.taxOverride !== null ? String(props.taxOverride) : '')
  // The avgiftsunderlag override is a switch (#91): on stores underlag 0 and
  // avgift 0, which the AGI declares as pay that is no underlag for
  // socialavgifter (FK131-FK134). A partial underlag cannot be declared, so
  // there is no amount to type. The avgift 0 that comes with the switch is
  // not a separate value, so the amount field starts empty under it.
  const [noUnderlag, setNoUnderlag] = useState(props.avgifterBasisOverride === 0)
  const [avgStr, setAvgStr] = useState(
    props.avgifterOverride !== null && props.avgifterBasisOverride !== 0
      ? String(props.avgifterOverride)
      : '',
  )
  const [reason, setReason] = useState(props.reason ?? '')
  const [saving, setSaving] = useState(false)
  // A save or clear that failed says so under its buttons (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)

  const hasOverride =
    props.taxOverride !== null ||
    props.avgifterOverride !== null ||
    props.avgifterBasisOverride !== null

  async function handleSave() {
    setFailure(null)
    setSaving(true)
    try {
      // Skatteavdrag is stated in whole kronor (öretal bortfaller): the
      // schema rejects öre, so drop them here instead of bouncing the save
      // with a 400 when someone types a decimal.
      const taxOverride = num(taxStr)
      const body = {
        tax_withheld_override: taxOverride === null ? null : Math.trunc(taxOverride),
        avgifter_amount_override: noUnderlag ? 0 : num(avgStr),
        avgifter_basis_override: noUnderlag ? 0 : null,
        reason: reason.trim() || null,
      }
      const res = await fetch(`/api/salary/runs/${props.runId}/employees/${props.employeeId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await res.json()
      if (!res.ok) {
        setFailure(`${t('save_failed')}: ${getUserErrorMessage(data, { locale: errorLocale, fallback: t('unknown_error') })}`)
        return
      }
      toast({ title: t('saved') })
      props.onSaved()
    } catch (err) {
      setFailure(`${t('save_failed')}: ${err instanceof Error ? getUserErrorMessage(err) : t('unknown_error')}`)
    } finally {
      setSaving(false)
    }
  }

  async function handleClear() {
    setFailure(null)
    setSaving(true)
    try {
      const res = await fetch(`/api/salary/runs/${props.runId}/employees/${props.employeeId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tax_withheld_override: null,
          avgifter_amount_override: null,
          avgifter_basis_override: null,
          reason: null,
        }),
      })
      if (!res.ok) {
        const data = await res.json()
        setFailure(`${t('clear_failed')}: ${getUserErrorMessage(data, { locale: errorLocale, fallback: t('unknown_error') })}`)
        return
      }
      setTaxStr('')
      setAvgStr('')
      setNoUnderlag(false)
      setReason('')
      toast({ title: t('cleared') })
      props.onSaved()
    } finally {
      setSaving(false)
    }
  }

  const fieldDisabled = props.disabled || saving

  return (
    <DetailSection
      kicker={t('title')}
      help={<HelpPopover>{t('description')}</HelpPopover>}
      aside={
        // Chips mark exceptions: the chip appears only once an override is
        // in effect; the show/hide toggle is the section's one action.
        <span className="-my-1 flex items-center gap-3">
          {hasOverride && <Badge variant="warning">{t('adjusted_badge')}</Badge>}
          <Button
            type="button"
            variant="outline"
            onClick={() => setExpanded((v) => !v)}
            disabled={props.disabled}
          >
            {expanded ? t('hide') : t('show')}
          </Button>
        </span>
      }
    >
      {expanded && (
        <>
          <SettingsRow label={t('tax_label')} htmlFor="tax_override" align="baseline">
            <SettingsInput
              id="tax_override"
              inputMode="decimal"
              placeholder={String(props.taxWithheld)}
              value={taxStr}
              onChange={(e) => setTaxStr(e.target.value)}
              disabled={fieldDisabled}
              className={FIELD_CLASS}
            />
            <SettingsRowNote>
              {t('calculated')} <span className="tabular-nums">{formatCurrency(props.taxWithheld)}</span>
            </SettingsRowNote>
          </SettingsRow>

          <SettingsRow label={t('avgifter_label')} htmlFor="avgifter_override" align="baseline">
            <SettingsInput
              id="avgifter_override"
              inputMode="decimal"
              placeholder={String(props.avgifterAmount)}
              value={noUnderlag ? '0' : avgStr}
              onChange={(e) => setAvgStr(e.target.value)}
              disabled={fieldDisabled || noUnderlag}
              className={FIELD_CLASS}
            />
            <SettingsRowNote>
              {t('calculated')} <span className="tabular-nums">{formatCurrency(props.avgifterAmount)}</span>
            </SettingsRowNote>
          </SettingsRow>

          <SettingsRow
            label={t('no_underlag_label')}
            htmlFor="avgifter_no_underlag"
            help={t('no_underlag_help')}
          >
            <SettingsRowNote>
              {t('basis_calculated')} <span className="tabular-nums">{formatCurrency(props.avgifterBasis)}</span>
            </SettingsRowNote>
            <Switch
              id="avgifter_no_underlag"
              checked={noUnderlag}
              onCheckedChange={setNoUnderlag}
              disabled={fieldDisabled}
            />
          </SettingsRow>

          <SettingsRow label={t('reason_label')} htmlFor="override_reason" align="baseline" borderless>
            <SettingsTextarea
              id="override_reason"
              rows={2}
              placeholder={t('reason_placeholder')}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={fieldDisabled}
            />
          </SettingsRow>

          <div className="flex flex-wrap gap-2 pt-3">
            <Button onClick={handleSave} disabled={fieldDisabled} loading={saving}>
              {t('save')}
            </Button>
            {hasOverride && (
              <Button
                variant="outline"
                onClick={handleClear}
                disabled={fieldDisabled}
              >
                {t('clear')}
              </Button>
            )}
          </div>
          <RowFailure className="pt-1">{failure}</RowFailure>
        </>
      )}
    </DetailSection>
  )
}
