'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { RowFailure } from '@/components/ui/row-failure'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Checkbox } from '@/components/ui/checkbox'
import { HelpPopover } from '@/components/ui/help-popover'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { roundOre } from '@/lib/money'
import { formatCurrency, formatRowAmount } from '@/lib/utils'
import type { DispositionsProposal } from '@/lib/bokslut/types'
import type { DeferredTaxSnapshot } from '@/lib/bokslut/tax-provision/deferred-tax-service'
import { manualDifferencesOf, ManualDifferencesEditor, manualDraft, type ManualDraft } from './ManualDifferencesEditor'

/**
 * The K3 uppskjuten skatt of the year (BFNAR 2012:1 kap. 29): the temporary
 * differences it is computed from, the judgement whether the year's tax loss
 * is recognised (29.29), and differences entered by hand. Saving answers the
 * recalculated dispositions; the posting is the "Uppskjuten skatt" card.
 */
export function DeferredTaxCard({
  periodId,
  snapshot,
  onSaved,
  onUnsavedChange,
}: {
  periodId: string
  snapshot: DeferredTaxSnapshot
  onSaved: (proposal: DispositionsProposal) => void
  /** Told whether something here is not saved, so that the step does not book without it. A stable function. */
  onUnsavedChange: (unsaved: boolean) => void
}) {
  const t = useTranslations('deferred_tax')
  const { canWrite, lockedTitle } = useViewerLock()
  // What is changed here and not saved: the rest of the card shows what is saved.
  const [changes, setChanges] = useState<{ lossRecognised?: boolean; lossReason?: string; manual?: ManualDraft[] }>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const saved = snapshot.assessment
  const savedManual = useMemo(() => saved.manual_items.map(manualDraft), [saved])
  const lossRecognised = changes.lossRecognised ?? saved.loss_recognised
  const lossReason = changes.lossReason ?? saved.loss_reason ?? ''
  const manual = changes.manual ?? savedManual
  const lossUnsaved =
    lossRecognised !== saved.loss_recognised || (lossRecognised && lossReason.trim() !== (saved.loss_reason ?? ''))
  const unsaved =
    (snapshot.closingDeficit > 0 && lossUnsaved) ||
    JSON.stringify(manualDifferencesOf(manual)) !== JSON.stringify(manualDifferencesOf(savedManual))
  useEffect(() => {
    onUnsavedChange(unsaved)
    return () => onUnsavedChange(false)
  }, [unsaved, onUnsavedChange])

  const kindLabel = {
    loss_carryforward: t('kind_loss_carryforward'),
    building: t('kind_building'),
    manual: t('kind_manual'),
  }

  const save = async () => {
    setError(null)
    const items = manualDifferencesOf(manual)
    if (!items) {
      setError(t('error_input'))
      return
    }
    if (lossRecognised && !lossReason.trim()) {
      setError(t('error_input'))
      return
    }
    setSaving(true)
    try {
      const res = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/deferred-tax`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          loss_recognised: lossRecognised,
          loss_reason: lossRecognised ? lossReason.trim() : null,
          manual_items: items,
        }),
      })
      const body = await res.json()
      if (!res.ok) {
        setError(getErrorMessage(body?.error) || t('save_failed'))
        return
      }
      // What was changed while the save ran is not saved.
      setChanges((now) => (now === changes ? {} : now))
      onSaved(body.data as DispositionsProposal)
    } catch (err) {
      setError(getErrorMessage(err) || t('save_failed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <CardTitle className="text-base">{t('title')}</CardTitle>
          <HelpPopover>{t('hint')}</HelpPopover>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {snapshot.needsInputs && (
          <AttnLine>
            {t('needs_inputs', { opening: formatCurrency(snapshot.opening), change: formatCurrency(snapshot.change) })}
          </AttnLine>
        )}
        {snapshot.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('none')}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('th_item')}</TableHead>
                <TableHead className="text-right">{t('th_difference')}</TableHead>
                <TableHead className="text-right">{t('th_deferred_tax')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {snapshot.items.map((item, index) => (
                <TableRow key={`${item.kind}-${index}`}>
                  <TableCell>{item.kind === 'manual' ? item.label : kindLabel[item.kind]}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatRowAmount(item.temporary_difference)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatRowAmount(item.deferred_tax)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <p className="text-xs tabular-nums text-muted-foreground">
          {t('summary', {
            opening: formatCurrency(snapshot.opening),
            closing: formatCurrency(snapshot.closing),
            change: formatCurrency(snapshot.change),
            rate: roundOre(snapshot.rate * 100),
          })}
        </p>

        {snapshot.closingDeficit > 0 && (
          <div className="space-y-2">
            <p className="text-sm tabular-nums">{t('deficit', { amount: formatCurrency(snapshot.closingDeficit) })}</p>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={lossRecognised}
                onCheckedChange={(checked) => setChanges((prev) => ({ ...prev, lossRecognised: checked === true }))}
              />
              {t('loss_recognised')}
              <HelpPopover>{t('loss_help')}</HelpPopover>
            </label>
            {lossRecognised && (
              <div className="space-y-1.5">
                <Label htmlFor="deferred-tax-loss-reason">{t('loss_reason')}</Label>
                <Textarea
                  id="deferred-tax-loss-reason"
                  value={lossReason}
                  onChange={(e) => setChanges((prev) => ({ ...prev, lossReason: e.target.value }))}
                  rows={2}
                />
              </div>
            )}
          </div>
        )}

        <ManualDifferencesEditor
          rows={manual}
          onChange={(rows) => setChanges((prev) => ({ ...prev, manual: rows }))}
          idPrefix="dt"
        />

        <RowFailure>{error}</RowFailure>
        <div className="flex justify-end">
          <Button type="button" onClick={() => void save()} loading={saving} disabled={!canWrite} title={lockedTitle}>
            {t('save')}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
