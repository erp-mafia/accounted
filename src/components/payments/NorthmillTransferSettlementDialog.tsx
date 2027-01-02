'use client'
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { SettlementPair } from '@/lib/payments/northmill/settlement'

export function NorthmillTransferSettlementDialog({ orderId, onClose, onDone }: { orderId: string; onClose: () => void; onDone: () => void }) {
  const t = useTranslations('northmill_signing')
  const [pairs, setPairs] = useState<SettlementPair[] | null>(null), [selected, setSelected] = useState('')
  const [confirmed, setConfirmed] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(false)
  const root = `/api/payments/northmill/transfers/${orderId}/settlement`
  useEffect(() => {
    const controller = new AbortController()
    void fetch(root, { cache: 'no-store', signal: controller.signal }).then(async r => { if (!r.ok) throw new Error('Review unavailable'); return r.json() })
      .then(body => { if (!controller.signal.aborted) setPairs(body.data.pairs) })
      .catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [root])
  async function settle() {
    const pair = pairs?.find(p => p.digest === selected)
    if (!pair || !confirmed) return
    setBusy(true)
    try {
      const response = await fetch(root, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ debit_id: pair.debit.id, credit_id: pair.credit.id, review_digest: pair.digest }) })
      if (!response.ok) throw new Error('Review changed')
      onDone(); onClose()
    } catch { setError(true) } finally { setBusy(false) }
  }
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent><DialogHeader><DialogTitle>{t('settle')}</DialogTitle></DialogHeader>
    <p className="text-sm text-muted-foreground">{t('settlement_help')}</p>
    {pairs?.length === 0 && <p className="text-sm">{t('no_bank_pair')}</p>}
    <div className="max-h-72 space-y-3 overflow-y-auto">{pairs?.map(pair => <Button key={pair.digest} variant={selected === pair.digest ? 'default' : 'outline'} className="h-auto w-full justify-start whitespace-normal p-3 text-left text-sm" aria-pressed={selected === pair.digest} onClick={() => { setSelected(pair.digest); setConfirmed(false) }}>
      <span>{formatDate(pair.debit.date)}: {formatCurrency(pair.debit.amount)}<br />{pair.debit.description}<br />{formatDate(pair.credit.date)}: {formatCurrency(pair.credit.amount)}<br />{pair.credit.description}</span>
    </Button>)}</div>
    {selected && <label className="flex items-start gap-2 text-sm"><Checkbox checked={confirmed} onCheckedChange={v => setConfirmed(v === true)} />{t('confirm_bank_pair')}</label>}
    {error && <p role="alert" className="text-sm text-destructive">{t('failed')}</p>}
    <div className="flex flex-wrap gap-2"><Button variant="outline" onClick={onClose}>{t('close')}</Button><Button disabled={!confirmed || busy} loading={busy} onClick={() => void settle()}>{t('settle')}</Button></div>
  </DialogContent></Dialog>
}
