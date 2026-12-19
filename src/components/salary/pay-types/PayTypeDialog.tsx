'use client'

import { useId, useState } from 'react'
import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { parseDecimalInput } from '@/lib/money'
import {
  employeeReportableProblem,
  isEmployeeReportableItemType,
  PAY_TYPE_ITEM_TYPES,
  type PayTypeItemType,
} from '@/lib/salary/pay-type-item-types'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'

/** The form as typed: strings until saved. */
export interface PayTypeDraft {
  code: string
  name: string
  item_type: PayTypeItemType
  account_number: string
  default_unit_price: string
  /** Employees may report it through their own login (only a line type they may report, with a price). */
  employee_reportable: boolean
}

export const EMPTY_PAY_TYPE_DRAFT: PayTypeDraft = {
  code: '',
  name: '',
  item_type: 'other',
  account_number: '',
  default_unit_price: '',
  employee_reportable: false,
}

const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/

type DraftField = 'code' | 'name' | 'account_number' | 'default_unit_price' | 'reportable_price'

/** Whether the draft opens the pay type to employees: only on a line type they may report. */
function opensToEmployees(draft: PayTypeDraft): boolean {
  return draft.employee_reportable && isEmployeeReportableItemType(draft.item_type)
}

/** The fields the form refuses before it asks the server. */
export function payTypeDraftErrors(draft: PayTypeDraft): DraftField[] {
  const errors: DraftField[] = []
  if (!CODE_RE.test(draft.code.trim())) errors.push('code')
  if (draft.name.trim().length === 0 || draft.name.trim().length > 80) errors.push('name')
  if (draft.account_number.trim() !== '' && !ACCOUNT_NUMBER_RE.test(draft.account_number.trim())) errors.push('account_number')
  if (draft.default_unit_price.trim() !== '' && parseDecimalInput(draft.default_unit_price) === null) {
    errors.push('default_unit_price')
  }
  // An employee reports a quantity: the run multiplies it by this price.
  if (
    opensToEmployees(draft) &&
    employeeReportableProblem({
      item_type: draft.item_type,
      default_unit_price: parseDecimalInput(draft.default_unit_price),
    }) !== null
  ) {
    errors.push('reportable_price')
  }
  return errors
}

/** The request body: an empty account or price is none. The code is sent on create only. */
export function payTypeRequestBody(draft: PayTypeDraft, creating: boolean): Record<string, unknown> {
  const account = draft.account_number.trim()
  const price = draft.default_unit_price.trim()
  return {
    ...(creating ? { code: draft.code.trim() } : {}),
    name: draft.name.trim(),
    item_type: draft.item_type,
    account_number: account === '' ? null : account,
    default_unit_price: price === '' ? null : parseDecimalInput(price),
    employee_reportable: opensToEmployees(draft),
  }
}

/**
 * Create or change a company pay type (convention 13: a form dialog). The
 * code is fixed once the pay type exists: it is what other systems send.
 */
export function PayTypeDialog({
  open,
  editing,
  draft,
  onDraftChange,
  saving,
  serverError,
  onSave,
  onClose,
}: {
  open: boolean
  editing: boolean
  draft: PayTypeDraft
  onDraftChange: (draft: PayTypeDraft) => void
  saving: boolean
  serverError: string | null
  onSave: () => void
  onClose: () => void
}) {
  const t = useTranslations('pay_types')
  const tLine = useTranslations('salary_run_employee')
  const id = useId()
  const [attempted, setAttempted] = useState(false)
  const errors = payTypeDraftErrors(draft)
  const errorFor = (field: DraftField) => attempted && errors.includes(field)
  const patch = (next: Partial<PayTypeDraft>) => onDraftChange({ ...draft, ...next })

  function handleSave() {
    setAttempted(true)
    if (errors.length > 0) return
    onSave()
  }

  function close() {
    setAttempted(false)
    onClose()
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving) close()
      }}
    >
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>{editing ? t('edit_title') : t('new_title')}</DialogTitle>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="space-y-2">
              <Label htmlFor={`${id}-code`}>{t('field_code')}</Label>
              <Input
                id={`${id}-code`}
                value={draft.code}
                onChange={(e) => patch({ code: e.target.value })}
                disabled={editing}
                maxLength={20}
                aria-invalid={errorFor('code') || undefined}
                className="font-mono"
              />
            </div>
            <div className="space-y-2 sm:col-span-2">
              <Label htmlFor={`${id}-name`}>{t('field_name')}</Label>
              <Input
                id={`${id}-name`}
                value={draft.name}
                onChange={(e) => patch({ name: e.target.value })}
                maxLength={80}
                aria-invalid={errorFor('name') || undefined}
              />
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor={`${id}-type`}>{t('field_item_type')}</Label>
            <Select value={draft.item_type} onValueChange={(v) => patch({ item_type: v as PayTypeItemType })}>
              <SelectTrigger id={`${id}-type`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PAY_TYPE_ITEM_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {tLine(`li_${type}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor={`${id}-account`}>{t('field_account')}</Label>
              <Input
                id={`${id}-account`}
                value={draft.account_number}
                onChange={(e) => patch({ account_number: e.target.value })}
                placeholder={t('account_placeholder')}
                inputMode="numeric"
                maxLength={4}
                aria-invalid={errorFor('account_number') || undefined}
                className="font-mono"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${id}-price`}>{t('field_unit_price')}</Label>
              <Input
                id={`${id}-price`}
                value={draft.default_unit_price}
                onChange={(e) => patch({ default_unit_price: e.target.value })}
                placeholder={t('unit_price_placeholder')}
                inputMode="decimal"
                aria-invalid={errorFor('default_unit_price') || errorFor('reportable_price') || undefined}
                className="tabular-nums"
              />
            </div>
          </div>

          {isEmployeeReportableItemType(draft.item_type) && (
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-0.5">
                <Label htmlFor={`${id}-reportable`}>{t('field_employee_reportable')}</Label>
                <p className="text-xs text-muted-foreground">{t('employee_reportable_help')}</p>
              </div>
              <Switch
                id={`${id}-reportable`}
                checked={draft.employee_reportable}
                onCheckedChange={(checked) => patch({ employee_reportable: checked })}
              />
            </div>
          )}

          {attempted && errors.length > 0 ? (
            <p className="text-xs text-destructive" aria-live="polite">
              {t(`invalid_${errors[0]}`)}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">{editing ? t('code_fixed') : t('code_help')}</p>
          )}

          {serverError ? <AttnLine>{serverError}</AttnLine> : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={close}>
            {t('cancel')}
          </Button>
          <Button type="button" onClick={handleSave} loading={saving}>
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
