'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Card, CardContent, CardHeader, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Label } from '@/components/ui/label'
import { RowFailure } from '@/components/ui/row-failure'
import { ColumnSelect } from '@/components/import/ColumnSelect'
import { ImportMappingPreview } from '@/components/import/ImportMappingPreview'
import type { DetectedColumns, BalanceColumnLayout } from '@/lib/import/opening-balance/types'

interface OpeningBalanceColumnMappingStepProps {
  headers: string[]
  previewRows: string[][]
  detectedColumns: DetectedColumns
  onConfirm: (columns: DetectedColumns) => void
  onBack: () => void
  isLoading: boolean
  /** Why the file could not be read with the chosen columns, if it could not. */
  error: string | null
}

export default function OpeningBalanceColumnMappingStep({
  headers,
  previewRows,
  detectedColumns,
  onConfirm,
  onBack,
  isLoading,
  error,
}: OpeningBalanceColumnMappingStepProps) {
  const [accountNumberCol, setAccountNumberCol] = useState<number | null>(
    detectedColumns.account_number_col >= 0 ? detectedColumns.account_number_col : null,
  )
  const [accountNameCol, setAccountNameCol] = useState<number | null>(
    detectedColumns.account_name_col,
  )
  const [layout, setLayout] = useState<BalanceColumnLayout>(
    detectedColumns.layout,
  )
  const [balanceCol, setBalanceCol] = useState<number | null>(
    detectedColumns.balance_col,
  )
  const [debitCol, setDebitCol] = useState<number | null>(
    detectedColumns.debit_col,
  )
  const [creditCol, setCreditCol] = useState<number | null>(
    detectedColumns.credit_col,
  )

  const t = useTranslations('import')
  const canContinue =
    accountNumberCol !== null &&
    (layout === 'net' ? balanceCol !== null : debitCol !== null && creditCol !== null)

  const handleConfirm = () => {
    if (accountNumberCol === null) return
    onConfirm({
      account_number_col: accountNumberCol,
      account_name_col: accountNameCol,
      layout,
      balance_col: layout === 'net' ? balanceCol : null,
      debit_col: layout === 'debit_credit' ? debitCol : null,
      credit_col: layout === 'debit_credit' ? creditCol : null,
      confidence: 1, // User-confirmed
    })
  }

  return (
    <Card>
      <CardHeader>
        <CardDescription>
          {t('ob_mapping_intro')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {/* Layout toggle */}
        <div className="space-y-2">
          <Label>{t('ob_mapping_layout')}</Label>
          <Select value={layout} onValueChange={(v) => setLayout(v as BalanceColumnLayout)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="net">{t('ob_mapping_layout_net')}</SelectItem>
              <SelectItem value="debit_credit">{t('ob_mapping_layout_debit_credit')}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <ColumnSelect required label={t('ob_mapping_account_number')} headers={headers} value={accountNumberCol} onChange={setAccountNumberCol} />
          <ColumnSelect label={t('ob_mapping_account_name')} headers={headers} value={accountNameCol} onChange={setAccountNameCol} />
          {layout === 'net' ? (
            <ColumnSelect required label={t('ob_mapping_balance')} headers={headers} value={balanceCol} onChange={setBalanceCol} />
          ) : (
            <>
              <ColumnSelect required label={t('ob_mapping_debit')} headers={headers} value={debitCol} onChange={setDebitCol} />
              <ColumnSelect required label={t('ob_mapping_credit')} headers={headers} value={creditCol} onChange={setCreditCol} />
            </>
          )}
        </div>

        {/* Preview */}
        <ImportMappingPreview headers={headers} rows={previewRows} numericCells />

        <div className="space-y-2">
          <div className="flex justify-between">
            <Button variant="ghost" onClick={onBack} disabled={isLoading}>
              {t('mapping_back')}
            </Button>
            <Button onClick={handleConfirm} disabled={!canContinue} loading={isLoading}>
              {t('mapping_continue')}
            </Button>
          </div>
          <RowFailure className="text-right">{error}</RowFailure>
        </div>
      </CardContent>
    </Card>
  )
}
