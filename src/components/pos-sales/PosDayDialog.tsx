'use client'

import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFailure, DialogFooter, DialogHeader, DialogTitle, useDialogFailure, DialogConsequence } from '@/components/ui/dialog'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { AttnLine } from '@/components/ui/attn-line'
import { VoucherLinesTable } from '@/components/bookkeeping/VoucherLinesTable'
import { voucherLineViews } from '@/lib/bookkeeping/voucher-line-view'
import { useToast } from '@/components/ui/use-toast'
import { outcomeToast } from '@/components/common/outcome-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { cn, formatCurrency, formatDate, formatRowAmount } from '@/lib/utils'
import { usePosReasonText } from './reason-text'
import type { PosDayDetailJson } from './types'

interface Props {
  dayId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onBooked: () => void
}

const NUM = 'text-right tabular-nums'

/**
 * One POS day: what was sold per VAT rate, how it was paid, what a person
 * must look at, and the voucher it books as. Booking is confirmed here, up
 * front (convention 10): the outcome sentence says what the click does, and
 * the request pins the version of the day shown (expected_raw_sha256), so a
 * newer fetch can never be booked unseen.
 */
export default function PosDayDialog({ dayId, open, onOpenChange, onBooked }: Props) {
  const t = useTranslations('pos_sales')
  const errorLocale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  const { toast } = useToast()
  const reasonText = usePosReasonText()
  const [detail, setDetail] = useState<PosDayDetailJson | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const [booking, setBooking] = useState(false)
  const [failure, setFailure] = useDialogFailure(open)

  const load = useCallback(async () => {
    setLoadFailed(false)
    try {
      const res = await fetch(`/api/pos-sales/days/${dayId}`)
      if (!res.ok) throw new Error(`day failed: ${res.status}`)
      const json = (await res.json()) as { data: PosDayDetailJson }
      setDetail(json.data)
    } catch {
      setLoadFailed(true)
    }
  }, [dayId])

  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const day = detail?.day ?? null
  const booked = Boolean(day?.journal_entry_id)
  const blocking = detail ? detail.reasons.some((r) => r.code !== 'provider_issue') : false
  const needsAck = detail ? detail.reasons.length > 0 && detail.acknowledgeable : false
  const canBook =
    canWrite && !!day && !booked && day.status !== 'empty' && !blocking && detail!.proposal.lines.length > 0 && (!needsAck || acknowledged)

  async function book() {
    setFailure(null)
    if (!day) return
    setBooking(true)
    try {
      const res = await fetch(`/api/pos-sales/days/${day.id}/book`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expected_raw_sha256: day.raw_sha256, ...(needsAck ? { acknowledge_issues: true } : {}) }),
      })
      const json = await res.json()
      if (!res.ok || json.error) {
        setFailure(`${t('book_failed')}: ${getErrorMessage(json, { context: 'transaction', statusCode: res.status, locale: errorLocale })}`)
        if (res.status === 409) void load()
        return
      }
      const voucher = json.data?.voucher_series && json.data?.voucher_number ? formatVoucher(json.data) : ''
      toast(outcomeToast({ title: t('booked_toast', { date: formatDate(day.business_date), voucher }) }, json.warnings, errorLocale))
      onBooked()
    } catch {
      setFailure(t('book_failed'))
    } finally {
      setBooking(false)
    }
  }

  const tendered = day ? day.tenders.reduce((sum, x) => sum + x.amount, 0) : 0
  const lines = detail?.proposal.lines ?? []

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide">
        <DialogHeader>
          <DialogTitle>{day ? t('dialog_title', { date: formatDate(day.business_date) }) : t('dialog_title_loading')}</DialogTitle>
          <DialogDescription>
            {detail
              ? t('dialog_description', {
                  venue: detail.connection.venue_name,
                  provider: detail.connection.provider_name,
                  receipts: detail.day.receipt_count,
                })
              : null}
          </DialogDescription>
        </DialogHeader>

        {loadFailed ? (
          <LoadError title={t('load_failed')} onRetry={() => void load()} />
        ) : !detail || !day ? (
          <LateReveal>
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="flex h-9 items-center gap-6 border-b-hairline">
                <Skeleton className="h-3.5 w-12" />
                <Skeleton className="h-3.5 w-40" />
                <Skeleton className="ml-auto h-3.5 w-20" />
                <Skeleton className="h-3.5 w-20" />
              </div>
            ))}
          </LateReveal>
        ) : (
          <div className="space-y-6">
            {detail.reasons.length > 0 && !booked ? (
              <div className="space-y-2">
                <AttnLine>{blocking ? t('review_blocking') : t('review_provider')}</AttnLine>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {detail.reasons.map((reason, i) => (
                    <li key={i}>{reasonText(reason)}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {day.changed_after_booking ? <AttnLine>{t('changed_after_booking')}</AttnLine> : null}

            <section className="space-y-2">
              <h3 className="font-sans text-xs font-medium text-muted-foreground">{t('section_vat')}</h3>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('col_rate')}</TableHead>
                    <TableHead className="text-right">{t('col_net')}</TableHead>
                    <TableHead className="text-right">{t('col_vat')}</TableHead>
                    <TableHead className="text-right">{t('col_gross')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {day.vat_groups.map((g) => (
                    <TableRow key={g.ratePercent}>
                      <TableCell>{g.ratePercent === 0 ? t('rate_zero') : t('rate_label', { rate: g.ratePercent })}</TableCell>
                      <TableCell className={NUM}>{formatRowAmount(g.net)}</TableCell>
                      <TableCell className={NUM}>{formatRowAmount(g.vat)}</TableCell>
                      <TableCell className={NUM}>{formatRowAmount(g.gross)}</TableCell>
                    </TableRow>
                  ))}
                  <TableRow>
                    <TableCell className="font-medium">{t('total')}</TableCell>
                    <TableCell className={cn(NUM, 'font-medium')}>{formatCurrency(day.net)}</TableCell>
                    <TableCell className={cn(NUM, 'font-medium')}>{formatCurrency(day.vat)}</TableCell>
                    <TableCell className={cn(NUM, 'font-medium')}>{formatCurrency(day.gross)}</TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </section>

            <section className="space-y-2">
              <h3 className="font-sans text-xs font-medium text-muted-foreground">{t('section_payments')}</h3>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('col_tender')}</TableHead>
                    <TableHead className="text-right">{t('col_receipts')}</TableHead>
                    <TableHead className="text-right">{t('col_tips')}</TableHead>
                    <TableHead className="text-right">{t('col_amount')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {day.tenders.map((x) => (
                    <TableRow key={`${x.kind}:${x.method}`}>
                      <TableCell>
                        {t(`tender_${x.kind}`)}
                        {x.kind === 'other' ? <span className="text-muted-foreground"> ({x.method})</span> : null}
                      </TableCell>
                      <TableCell className={NUM}>{x.receiptCount}</TableCell>
                      <TableCell className={NUM}>{x.tips ? formatRowAmount(x.tips) : ''}</TableCell>
                      <TableCell className={NUM}>{formatRowAmount(x.amount)}</TableCell>
                    </TableRow>
                  ))}
                  <TableRow>
                    <TableCell className="font-medium">{t('total')}</TableCell>
                    <TableCell />
                    <TableCell className={cn(NUM, 'font-medium')}>{formatCurrency(day.tips)}</TableCell>
                    <TableCell className={cn(NUM, 'font-medium')}>{formatCurrency(tendered)}</TableCell>
                  </TableRow>
                </TableBody>
              </Table>
              <p className="text-xs text-muted-foreground">
                {t('discounts_refunds', {
                  discounts: formatCurrency(detail.day.day.discounts),
                  refunds: detail.day.day.refunds.count,
                  refundAmount: formatCurrency(detail.day.day.refunds.gross),
                })}
              </p>
            </section>

            {lines.length > 0 ? (
              <section className="space-y-2">
                <h3 className="font-sans text-xs font-medium text-muted-foreground">
                  {booked ? t('section_lines_booked') : t('section_lines')}
                </h3>
                <VoucherLinesTable lines={voucherLineViews(lines)} withCurrency showTotals />
              </section>
            ) : null}

            {needsAck && !booked ? (
              <label className="flex items-center gap-2 text-[13px]">
                <Checkbox checked={acknowledged} onCheckedChange={(v) => setAcknowledged(v === true)} />
                <span>{t('acknowledge')}</span>
              </label>
            ) : null}

            {booked ? (
              <p className="text-[13px]">
                {t('booked_outcome')}{' '}
                <Link href={`/bookkeeping/${day.journal_entry_id}`} className="underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground">
                  {t('open_voucher')}
                </Link>
              </p>
            ) : day.status === 'empty' ? (
              <p className="text-[13px] text-muted-foreground">{t('empty_day')}</p>
            ) : canBook ? (
              <p className="text-[13px] text-muted-foreground">{t('confirm_outcome', { date: formatDate(day.business_date) })}</p>
            ) : null}
          </div>
        )}

        <DialogFooter>
          {failure ? (
            <DialogFailure>{failure}</DialogFailure>
          ) : day && canBook && !booked ? (
            <DialogConsequence>{t('book_consequence', { date: formatDate(day.business_date) })}</DialogConsequence>
          ) : null}
          {day ? (
            <Button variant="outline" asChild>
              <a href={`/api/pos-sales/days/${day.id}/report`} target="_blank" rel="noopener noreferrer">
                {t('view_report')}
              </a>
            </Button>
          ) : null}
          {blocking && !booked ? (
            <Button variant="outline" asChild>
              <Link href="/settings/pos">{t('fix_mapping')}</Link>
            </Button>
          ) : null}
          {!booked && day?.status !== 'empty' ? (
            <Button onClick={() => void book()} disabled={!canBook} loading={booking}>
              {t('book_button')}
            </Button>
          ) : (
            <Button onClick={() => onOpenChange(false)}>
              {t('close')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
