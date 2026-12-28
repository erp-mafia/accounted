'use client'

import { useTranslations } from 'next-intl'
import { PlusIcon, XMarkIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { DEDUCTION_BUYERS_MAX } from '@/lib/invoices/deduction-buyers'
import { EMPTY_BUYER_ROW, type BuyerFormRow, type BuyerFormState } from '@/lib/invoices/deduction-buyers-form'
import { cn, formatCurrency } from '@/lib/utils'

const LABEL_CLASS = 'text-[13px] font-normal'
const HINT_CLASS = 'text-xs text-muted-foreground'

/** The id of a buyer's name field: the editor's next step moves the focus there. */
export const buyerNameFieldId = (index: number) => `deduction-buyer-name-${index}`

/**
 * The buyers who share the skattereduktion, in place of the editor's one
 * personnummer field: name, personnummer and share per buyer, with the kronor
 * each one gets as it is typed. The rules are lib/invoices/deduction-buyers.ts.
 */
export function DeductionBuyersFields({
  rows,
  state,
  numberPlaceholder,
  onChange,
  onRemove,
}: {
  rows: readonly BuyerFormRow[]
  state: BuyerFormState
  /** The masked number a buyer already has, shown where none is typed. */
  numberPlaceholder: (row: BuyerFormRow) => string | null
  onChange: (rows: BuyerFormRow[]) => void
  onRemove: (index: number) => void
}) {
  const t = useTranslations('invoice_editor')
  const patch = (index: number, fields: Partial<BuyerFormRow>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...fields } : row)))

  return (
    <div>
      {rows.map((row, index) => {
        const amount = state.amounts[index]
        const number = index + 1
        const heading = t('deduction_buyer_heading', { number })
        return (
          <div
            // The fields are controlled and a row holds nothing of its own.
            key={index}
            role="group"
            aria-label={heading}
            className={cn(index > 0 && 'mt-4 border-t-hairline pt-4')}
          >
            <div className="mb-2 flex min-h-7 items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground tabular-nums">
                {heading}
                {amount ? ` · ${formatCurrency(amount, 'SEK')}` : null}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('deduction_buyer_remove', { number })}
                onClick={() => onRemove(index)}
              >
                <XMarkIcon className="h-4 w-4" />
              </Button>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_6rem]">
              <div className="col-span-2 space-y-2 sm:col-span-1">
                <Label htmlFor={buyerNameFieldId(index)} className={LABEL_CLASS}>
                  {t('deduction_buyer_name_label')}
                </Label>
                <Input
                  id={buyerNameFieldId(index)}
                  value={row.name}
                  maxLength={200}
                  autoComplete="off"
                  data-ph-mask=""
                  onChange={(event) => patch(index, { name: event.target.value })}
                />
              </div>
              <div className="min-w-0 space-y-2">
                <Label htmlFor={`deduction-buyer-number-${index}`} className={LABEL_CLASS}>
                  {t('deduction_buyer_number_label')}
                </Label>
                <Input
                  id={`deduction-buyer-number-${index}`}
                  value={row.personnummer}
                  maxLength={20}
                  autoComplete="off"
                  data-ph-mask=""
                  placeholder={numberPlaceholder(row) ?? t('deduction_personnummer_placeholder')}
                  onChange={(event) => patch(index, { personnummer: event.target.value })}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor={`deduction-buyer-share-${index}`} className={LABEL_CLASS}>
                  {t('deduction_buyer_share_label')}
                </Label>
                <Input
                  id={`deduction-buyer-share-${index}`}
                  value={row.share}
                  inputMode="decimal"
                  autoComplete="off"
                  className="text-right tabular-nums"
                  onChange={(event) => patch(index, { share: event.target.value })}
                />
              </div>
            </div>
          </div>
        )
      })}
      {state.problem && (
        <p role="status" className="mt-2 text-sm text-destructive">
          {state.problem}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        {rows.length < DEDUCTION_BUYERS_MAX && (
          <Button type="button" variant="outline" onClick={() => onChange([...rows, { ...EMPTY_BUYER_ROW }])}>
            <PlusIcon className="h-4 w-4" />
            {t('deduction_buyer_add')}
          </Button>
        )}
        <p className={HINT_CLASS}>{t('deduction_buyers_hint')}</p>
      </div>
    </div>
  )
}
