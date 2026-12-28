'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { ImportNotices } from '@/components/import/ImportNotices'
import type { ImportNotice } from '@/lib/import/notices'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import OpeningBalanceRowEditor, {
  type EditableRow,
  type OpeningBalanceEditorState,
} from './OpeningBalanceRowEditor'

interface OpeningBalanceEditStepProps {
  /** The file's rows, or the rows as they were when the person last left this
   *  step. None when the balances are entered by hand: one blank row then. */
  rows: Omit<EditableRow, 'id'>[]
  /** The balances are entered by hand, not read from a file. */
  withoutFile?: boolean
  onContinue: (rows: EditableRow[]) => void
  onBack: () => void
  /** What the parser noticed about the file (lib/import/notices.ts). */
  notices?: ImportNotice[]
}

// No error on it: nothing has been typed that could be wrong. The grid still
// holds Fortsätt back until the row has an account and an amount.
const BLANK_ROW: Omit<EditableRow, 'id'> = {
  account_number: '',
  account_name: '',
  debit_amount: 0,
  credit_amount: 0,
  validation_errors: [],
  bas_match: null,
}

let idCounter = 0
function generateId() {
  return `row_${++idCounter}_${Date.now()}`
}

export default function OpeningBalanceEditStep({
  rows: initialRows,
  withoutFile = false,
  onContinue,
  onBack,
  notices = [],
}: OpeningBalanceEditStepProps) {
  const t = useTranslations('import')
  const tCommon = useTranslations('common')
  const seedRows = useMemo<EditableRow[]>(
    () =>
      (initialRows.length > 0 ? initialRows : [BLANK_ROW]).map((r) => ({
        id: generateId(),
        account_number: r.account_number,
        account_name: r.account_name,
        debit_amount: r.debit_amount,
        credit_amount: r.credit_amount,
        validation_errors: [...r.validation_errors],
        bas_match: r.bas_match,
      })),
    [initialRows],
  )
  const [state, setState] = useState<OpeningBalanceEditorState | null>(null)

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t(withoutFile ? 'ob_by_hand_title' : 'ob_edit_title')}</CardTitle>
        <CardDescription>{t(withoutFile ? 'ob_by_hand_description' : 'ob_edit_description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* The grid below recomputes the balance live, so the parser's
            unbalanced notice would say the same thing twice. */}
        <ImportNotices notices={notices.filter((n) => n.code !== 'ob_unbalanced')} />
        {/* The parser has merged a file's rows, and rows the person has been
            through once come back as they left them. */}
        <OpeningBalanceRowEditor
          initialRows={seedRows}
          mergeAccounts={false}
          balanceSheetOnly={withoutFile}
          onChange={setState}
        />

        <div className="flex justify-between pt-2">
          <Button variant="ghost" onClick={onBack}>
            {tCommon('back')}
          </Button>
          <Button onClick={() => state && onContinue(state.rows)} disabled={!state?.canSubmit}>
            {t('ob_edit_continue')}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
