'use client'

import { useState, useEffect, useMemo, useRef } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogFailure,
  useDialogFailure,
  DialogConsequence,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { KonteringLinesEditor } from '@/components/bookkeeping/KonteringLinesEditor'
import RattelseExplainer from '@/components/bookkeeping/RattelseExplainer'
import { AddAccountDialog } from '@/components/bookkeeping/AddAccountDialog'
import CorrectionPreview from '@/components/bookkeeping/CorrectionPreview'
import CorrectionBalances from '@/components/bookkeeping/CorrectionBalances'
import VoucherWarningsDialog from '@/components/bookkeeping/VoucherWarningsDialog'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import {
  autoCorrectionDescription,
  correctionDescriptionForSubmit,
} from '@/components/bookkeeping/correction-entry-description'
import { nextLineDescriptionForAccountChange } from '@/components/bookkeeping/correction-line-description'
import {
  correctionLinesNegateOriginal,
  originalToCorrectionLines,
  type CorrectionFormLine,
} from '@/components/bookkeeping/correction-negation'
import { useToast } from '@/components/ui/use-toast'
import { useAccounts, useFiscalPeriods } from '@/lib/reference-data/hooks'
import { huvudbokDrilldownHref } from '@/lib/reports/report-drilldown'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { getErrorMessageAfter } from '@/lib/errors/get-error-message-after'
import { SpinnerIcon } from '@/components/icons'
import { formatAmount, formatDate } from '@/lib/utils'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import {
  changeCorrectionLineAccount,
  getSelectableCorrectionCatalog,
} from '@/lib/bookkeeping/correction-line-account'
import { splitCreateAccountPrefill } from '@/lib/bookkeeping/create-account-prefill'
import { loadBasCatalog, type CatalogAccount } from '@/lib/bookkeeping/bas-catalog-client'
import type { JournalEntry, JournalEntryLine } from '@/types'

type CorrectionLine = CorrectionFormLine

/** The overrides a resubmit carries after the user confirmed a refusal. */
interface SubmitFlags {
  allowDeepChain?: boolean
  sidesSwapped?: boolean
  /** The booking-time warning codes the person confirmed (VoucherWarningsDialog). */
  acknowledgedWarnings?: string[]
}

interface Props {
  entry: JournalEntry
  open: boolean
  onOpenChange: (open: boolean) => void
  onCorrected: () => void
}

export default function CorrectionEntryDialog({ entry, open, onOpenChange, onCorrected }: Props) {
  const { toast } = useToast()
  const t = useTranslations('journal_detail')
  const tCommon = useTranslations('common')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  // The full chart (deactivated rows included) comes from the session cache
  // (lib/reference-data); only the static BAS catalogue is loaded per open,
  // and it is module-cached after the first time.
  const { accounts, isLoading: accountsLoading, error: accountsError, refresh: refreshAccounts } = useAccounts(false)
  const { periods } = useFiscalPeriods()
  const [catalog, setCatalog] = useState<CatalogAccount[]>([])
  const [catalogStatus, setCatalogStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const accountsStatus: 'loading' | 'ready' | 'error' =
    accountsLoading || catalogStatus === 'loading'
      ? 'loading'
      : accountsError || catalogStatus === 'error'
        ? 'error'
        : 'ready'
  const [lines, setLines] = useState<CorrectionLine[]>([])
  const [description, setDescription] = useState('')
  // The rättelse's own date (crm#1368). Prefilled with the original's; the
  // storno stays on the original's date.
  const [entryDate, setEntryDate] = useState('')
  // The original's own date takes no write (its year locked or closed, or on
  // or before the lock date): the server books the storno and, without a
  // date of its own, the rättelse in the first open period. Read when the
  // dialog opens, best-effort: unknown keeps the ordinary hint.
  const [originalLock, setOriginalLock] = useState<'locked' | 'closed' | null>(null)
  const originalLocked = originalLock !== null
  const [isSubmitting, setIsSubmitting] = useState(false)
  // A refused ändringsverifikat says so in the footer in front (DialogFailure), never in a toast.
  const [dialogFailure, setDialogFailure] = useDialogFailure(open)
  // Non-null when the server refused with CORRECTION_CHAIN_TOO_DEEP: holds the
  // reported chain depth and opens the bypass confirm ("Rätta ändå").
  const [deepChainDepth, setDeepChainDepth] = useState<number | null>(null)
  // True when the server refused lines that are the original with debit and
  // credit swapped (MEANINGLESS_CORRECTION, negates_original): a second
  // reversal unless the original itself had the sides swapped (crm#1397).
  const [negatesOriginal, setNegatesOriginal] = useState(false)
  const [voucherWarnings, setVoucherWarnings] = useState<VoucherWarning[] | null>(null)
  // The overrides of the last submit, so a second confirm keeps the first.
  const lastFlags = useRef<SubmitFlags>({})
  // Index of the line whose combobox opened the create dialog, and the search
  // string it was showing. Null index = the dialog is closed.
  const [creatingAccountForLine, setCreatingAccountForLine] = useState<number | null>(null)
  const [createAccountPrefill, setCreateAccountPrefill] = useState('')

  const activeAccounts = useMemo(
    () => accounts.filter((account) => account.is_active),
    [accounts],
  )
  const selectableCatalog = useMemo(
    () => getSelectableCorrectionCatalog(accounts, catalog),
    [accounts, catalog],
  )
  const accountNameSources = useMemo(
    () => [...accounts, ...catalog],
    [accounts, catalog],
  )

  const accountName = (number: string) =>
    accountNameSources.find((a) => a.account_number === number)?.account_name
  // A new tab: following the link must not throw away the half-made rättelse.
  const accountHref = (number: string) => {
    const day = entry.entry_date?.slice(0, 10) ?? ''
    const year = periods.find((p) => p.period_start <= day && day <= p.period_end)
    return huvudbokDrilldownHref(number, year ? { fromDate: year.period_start, toDate: year.period_end } : {})
  }

  const originalLines = ((entry.lines || []) as JournalEntryLine[])
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order)

  useEffect(() => {
    if (open) {
      // Pre-fill with the original entry's lines, sides as posted: the user
      // edits what the verifikat should have been, the storno is automatic.
      setLines(originalToCorrectionLines(originalLines))
      // Pre-fill the verifikationstext with the same auto text the server
      // would generate; only a user edit is sent along (see handleSubmit).
      setDescription(autoCorrectionDescription(entry.description))
      setEntryDate(entry.entry_date?.slice(0, 10) || '')
      void loadCatalog()
    }
  }, [open, entry.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Whether the original's date is locked: then the date field starts empty
  // (the first open period's day) unless the person already typed one.
  useEffect(() => {
    setOriginalLock(null)
    const prefill = entry.entry_date?.slice(0, 10) || ''
    if (!open || !prefill) return
    let cancelled = false
    void fetch(`/api/bookkeeping/fiscal-periods/period-status?date=${encodeURIComponent(prefill)}`)
      .then(async (res) => {
        if (!res.ok) return
        const { data } = await res.json()
        if (cancelled || (data?.status !== 'locked' && data?.status !== 'closed')) return
        setOriginalLock(data.status)
        setEntryDate((current) => (current === prefill ? '' : current))
      })
      .catch(() => {
        // Best-effort: unread, the ordinary hint stays and the server still
        // dates the storno and the rättelse where the books take them.
      })
    return () => {
      cancelled = true
    }
  }, [open, entry.id, entry.entry_date])

  async function loadCatalog() {
    setCatalogStatus('loading')
    try {
      setCatalog(await loadBasCatalog())
      setCatalogStatus('ready')
    } catch {
      setCatalog([])
      setCatalogStatus('error')
    }
  }

  const updateLine = (index: number, field: keyof CorrectionLine, value: string) => {
    setLines((prev) =>
      prev.map((l, i) => {
        if (i !== index) return l
        const next = { ...l, [field]: value }
        // When the account changes, refresh the auto-filled description to the
        // new account's name. Without this, a description carried over from the
        // original entry (e.g. 2393 "Lån från närstående personer, långfristig
        // del") stays stale on the newly chosen account (e.g. 2893, kortfristig).
        if (field === 'account_number' && value) {
          next.line_description = nextLineDescriptionForAccountChange(
            l.line_description,
            l.account_number,
            value,
            accounts,
          )
        }
        return next
      })
    )
  }

  const updateLineAccount = (index: number, accountNumber: string) => {
    setLines((prev) => prev.map((line, lineIndex) => (
      lineIndex === index
        ? changeCorrectionLineAccount(line, accountNumber, accountNameSources)
        : line
    )))
  }

  const addLine = () => {
    setLines((prev) => [...prev, { account_number: '', debit_amount: '', credit_amount: '', line_description: '' }])
  }

  const removeLine = (index: number) => {
    setLines((prev) => prev.filter((_, i) => i !== index))
  }

  const closeCreateAccount = () => {
    setCreatingAccountForLine(null)
    setCreateAccountPrefill('')
  }

  // A number that is neither in the company chart nor in BAS 2026 (a retired
  // account such as 8022, or a company-specific underkonto) would otherwise be
  // a dead end here: the rättelse can only post to accounts that exist in the
  // chart. Creating it inline keeps the half-finished rättelse intact.
  const handleAccountCreated = async (account: { account_number: string; account_name?: string }) => {
    await invalidateReferenceData('ref:accounts')
    if (creatingAccountForLine != null) {
      // The refreshed cache is not visible in this closure, so the
      // fresh account's own name is passed alongside the stale sources. The
      // reactivate path reports no name, but that account is already in
      // `accounts` (the fetch includes deactivated rows).
      const created = account.account_name
        ? [{ account_number: account.account_number, account_name: account.account_name }]
        : []
      setLines((prev) => prev.map((line, index) => (
        index === creatingAccountForLine
          ? changeCorrectionLineAccount(line, account.account_number, [...accountNameSources, ...created])
          : line
      )))
    }
    closeCreateAccount()
  }

  const { totalDebit: roundedDebit, totalCredit: roundedCredit, balanced: isBalanced } = lineBalance(lines)

  const hasValidLines = lines.length >= 2 && lines.every((l) => l.account_number.length === 4)

  const originalDate = entry.entry_date?.slice(0, 10) || ''
  const dateChanged = entryDate.length > 0 && entryDate !== originalDate

  // The lines are the original with debit and credit swapped: typing the
  // reversal by hand on top of the automatic storno reverses it twice
  // (crm#1397). Same verdict as the engine's guard, known before posting.
  const linesNegateOriginal = isBalanced && hasValidLines && correctionLinesNegateOriginal(lines, originalLines)

  async function handleSubmit(flags: SubmitFlags = {}) {
    if (!isBalanced || !hasValidLines) return

    lastFlags.current = flags
    // Ask first; only a user who says the original had the sides swapped
    // resubmits (the engine refuses it anyway without that override).
    if (!flags.sidesSwapped && linesNegateOriginal) {
      setNegatesOriginal(true)
      return
    }
    setDialogFailure(null)
    setIsSubmitting(true)
    try {
      const apiLines = lines.map((l) => ({
        account_number: l.account_number,
        debit_amount: parseFloat(l.debit_amount) || 0,
        credit_amount: parseFloat(l.credit_amount) || 0,
        line_description: l.line_description || accountName(l.account_number) || undefined,
      }))

      const res = await fetch(`/api/bookkeeping/journal-entries/${entry.id}/correct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lines: apiLines,
          // Only sent when the user changed the auto prefill: the server
          // fallback ("Rättelse: <original>") stays the source of truth.
          description: correctionDescriptionForSubmit(description, entry.description),
          ...(dateChanged ? { entry_date: entryDate } : {}),
          ...(flags.allowDeepChain ? { allow_deep_chain: true } : {}),
          ...(flags.sidesSwapped ? { sides_swapped: true } : {}),
          ...(flags.acknowledgedWarnings ? { acknowledged_warnings: flags.acknowledgedWarnings } : {}),
        }),
      })

      const result = await res.json()

      if (!res.ok) {
        // Chain-depth guard: open the bypass confirm instead of a dead-end
        // toast. "Rätta ändå" resubmits with allow_deep_chain=true.
        const structured = (result as { error?: { code?: string; details?: { depth?: number; reason?: string; warnings?: VoucherWarning[] } } })?.error
        // Booking-time warnings on the corrected lines: "Bokför ändå" resends
        // with every flag of this attempt plus the codes the dialog showed.
        if (structured?.code === 'VOUCHER_NEEDS_CONFIRMATION' && Array.isArray(structured.details?.warnings)) {
          setVoucherWarnings(structured.details.warnings)
          return
        }
        if (structured?.code === 'CORRECTION_CHAIN_TOO_DEEP') {
          setDeepChainDepth(structured.details?.depth ?? 3)
          return
        }
        // A second reversal: ask instead of a dead-end toast. Only a user
        // who says the original had the sides swapped resubmits it.
        if (structured?.code === 'MEANINGLESS_CORRECTION' && structured.details?.reason === 'negates_original') {
          setNegatesOriginal(true)
          return
        }
        const error = new Error('Failed to create correction') as Error & { body?: unknown; status?: number }
        error.body = result
        error.status = res.status
        throw error
      }
      setDeepChainDepth(null)
      setNegatesOriginal(false)

      const correctedId = result.data?.corrected?.id

      toast({
        title: t('correction_done_title'),
        description: t('correction_done_description'),
        action: correctedId ? (
          <Button variant="outline" asChild>
            <Link href={`/bookkeeping/${correctedId}`}>{t('recordate_show_correction')}</Link>
          </Button>
        ) : undefined,
      })
      onOpenChange(false)
      onCorrected()
    } catch (err) {
      const anyErr = err as { body?: unknown; status?: number }
      setDialogFailure(getErrorMessageAfter(t('correction_failed'), anyErr.body ?? err, { context: 'journal_entry', statusCode: anyErr.status, locale }))
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide">
        <DialogHeader>
          {/* Convention 7: the how-it-works copy lives behind the "?", not in
              the dialog flow. */}
          <div className="flex items-center gap-2">
            <DialogTitle>{t('correction_title')}</DialogTitle>
            <RattelseExplainer>
              <p>{t('correction_help_how')}</p>
              <p>{t('correction_help_trace')}</p>
              <p>{t('correction_help_remove_account', { reverse: t('reverse_action') })}</p>
            </RattelseExplainer>
          </div>
        </DialogHeader>

        {/* Original entry metadata: lines live inside CorrectionPreview below */}
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm text-muted-foreground flex-wrap">
            <span className="text-muted-foreground">{t('recordate_original')}</span>
            <span className="font-mono">{formatVoucher(entry)}</span>
            <span className="tabular-nums">{formatDate(entry.entry_date)}</span>
          </div>
          <p className="text-sm">{entry.description}</p>
        </div>

        {/* Live diff: original | storno | correction | förändring */}
        <CorrectionPreview originalLines={originalLines} correctedLines={lines} />

        {/* Verifikationstext for the new (corrected) entry. Pre-filled with
            the auto text; editable so a header named after the wrong account
            is not echoed on the correction (issue #1031). */}
        <div className="space-y-1">
          <Label htmlFor="correction-description">{t('correct_metadata_text_label')}</Label>
          <Input
            id="correction-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={autoCorrectionDescription(entry.description)}
            // ph-no-capture: the placeholder echoes the posted entry's
            // description, and replay masking covers values, not attributes.
            className="ph-no-capture"
          />
          <p className="text-xs text-muted-foreground">{t('correction_text_hint')}</p>
        </div>

        {/* The rättelse's date: the storno keeps the original's (crm#1368), or
            both go to the first open period when the original's is locked. */}
        <div className="space-y-1">
          <Label htmlFor="correction-entry-date">{t('correction_date_label')}</Label>
          <Input
            id="correction-entry-date"
            type="date"
            value={entryDate}
            onChange={(e) => setEntryDate(e.target.value)}
            className="w-44"
          />
          <p className="text-xs text-muted-foreground">
            {originalLocked
              ? t('correction_date_hint_locked', { voucher: formatVoucher(entry), date: formatDate(entry.entry_date) })
              : t('correction_date_hint', { date: formatDate(entry.entry_date) })}
          </p>
          {/* A closed year: the open year's result takes the correction, which
              is not always the right home for it (K3 10.12, K2 2.12). */}
          {originalLock === 'closed' && (
            <p className="text-xs text-muted-foreground">{t('correction_closed_year_note')}</p>
          )}
        </div>

        {/* Corrected lines (editable) */}
        <div className="space-y-2">
          <div className="space-y-1">
            <p className="text-sm font-medium">{t('correction_lines_label')}</p>
            <p className="text-xs text-muted-foreground">
              {t('correction_lines_hint', { voucher: formatVoucher(entry) })}
            </p>
          </div>

          {accountsStatus !== 'ready' && (
            <div className="flex items-center justify-between gap-3 rounded-lg p-3 text-sm text-muted-foreground bg-control shadow-raised">
              <span className="flex items-center gap-2">
                {accountsStatus === 'loading' && <SpinnerIcon className="h-4 w-4 animate-spin" />}
                {accountsStatus === 'loading' ? t('accounts_loading') : t('accounts_load_failed')}
              </span>
              {accountsStatus === 'error' && (
                <Button variant="outline" onClick={() => void refreshAccounts()}>
                  {t('accounts_retry')}
                </Button>
              )}
            </div>
          )}

          <KonteringLinesEditor
            lines={lines}
            accounts={activeAccounts}
            catalog={selectableCatalog}
            onAccountChange={updateLineAccount}
            onAmountChange={(index, field, value) => updateLine(index, field, value)}
            renderDescription={(index) => {
              const { account_number: number, line_description: text } = lines[index]
              const name = accountName(number)
              if (number.length !== 4) return null
              return (
                <div className="py-1 text-sm">
                  <Link
                    href={accountHref(number)}
                    target="_blank"
                    className="underline underline-offset-[3px] decoration-foreground/25 hover:text-strong"
                  >
                    {name ?? number}
                  </Link>
                  {text && text !== name && <p className="text-xs text-muted-foreground">{text}</p>}
                </div>
              )
            }}
            onAdd={addLine}
            onRemove={removeLine}
            onCreateAccount={(index, prefill) => {
              setCreatingAccountForLine(index)
              setCreateAccountPrefill(prefill)
            }}
            accountsDisabled={accountsStatus !== 'ready'}
            header={false}
            labels={{
              account: t('correction_line_account'),
              description: t('correction_line_description'),
              debit: t('correction_line_debit'),
              credit: t('correction_line_credit'),
              addRow: t('correction_line_add'),
              removeRow: t('correction_line_remove'),
            }}
          />

          {/* Balance summary */}
          <div className="flex justify-end gap-6 text-sm pt-2 border-t-hairline">
            <div>
              <span className="text-muted-foreground mr-2">{t('correction_line_debit')}:</span>
              <span className={!isBalanced ? 'text-destructive font-medium' : 'font-medium'}>
                {formatAmount(roundedDebit)}
              </span>
            </div>
            <div>
              <span className="text-muted-foreground mr-2">{t('correction_line_credit')}:</span>
              <span className={!isBalanced ? 'text-destructive font-medium' : 'font-medium'}>
                {formatAmount(roundedCredit)}
              </span>
            </div>
          </div>

          {!isBalanced && roundedDebit + roundedCredit > 0 && (
            <p className="text-sm text-destructive">{t('correction_unbalanced')}</p>
          )}

          {linesNegateOriginal && (
            <p className="attn text-xs">
              {t('negates_original_inline', { voucher: formatVoucher(entry) })}{' '}
              <button
                type="button"
                className="underline underline-offset-[3px]"
                onClick={() => setLines(originalToCorrectionLines(originalLines))}
              >
                {t('negates_original_reset')}
              </button>
            </p>
          )}
        </div>

        {open && (
          <CorrectionBalances
            accountHref={accountHref}
            originalLines={originalLines}
            correctedLines={lines}
            originalDate={originalDate}
            entryDate={entryDate}
            originalLocked={originalLocked}
          />
        )}

        <DialogFooter>
          {dialogFailure ? (
            <DialogFailure>{dialogFailure}</DialogFailure>
          ) : (
            <DialogConsequence>{t('correction_pair_consequence', { voucher: formatVoucher(entry) })}</DialogConsequence>
          )}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isSubmitting}>
            {tCommon('cancel')}
          </Button>
          <Button
            onClick={() => handleSubmit()}
            disabled={!isBalanced || !hasValidLines || (entryDate.length === 0 && !originalLocked) || isSubmitting}
            loading={isSubmitting}
          >
            {isSubmitting ? t('correction_creating') : t('correction_title')}
          </Button>
        </DialogFooter>

        {/* Chain-depth guard confirm: the server refused because this entry
            already sits deep in a rättelse chain. Advisory, never a dead end:
            "Rätta ändå" resubmits with allow_deep_chain=true. */}
        <Dialog open={deepChainDepth != null} onOpenChange={(next) => { if (!next) setDeepChainDepth(null) }}>
          <DialogContent size="confirm">
            <DialogHeader>
              <DialogTitle>{t('deep_chain_title')}</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">
              {t('deep_chain_body', { depth: deepChainDepth ?? 3 })}
            </p>
            <DialogFooter>
              {dialogFailure ? (
                <DialogFailure>{dialogFailure}</DialogFailure>
              ) : (
                <DialogConsequence>{t('correction_pair_consequence', { voucher: formatVoucher(entry) })}</DialogConsequence>
              )}
              <Button variant="ghost" onClick={() => setDeepChainDepth(null)} disabled={isSubmitting}>
                {t('deep_chain_cancel')}
              </Button>
              <Button
                onClick={() => { setDeepChainDepth(null); void handleSubmit({ ...lastFlags.current, allowDeepChain: true }) }}
                disabled={isSubmitting}
              >
                {t('deep_chain_correct_anyway')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Second-reversal confirm (crm#1397): the lines are the original
            with debit and credit swapped. Cancelling is the default; the
            override is for an original booked the wrong way round. */}
        <Dialog open={negatesOriginal} onOpenChange={(next) => { if (!next) setNegatesOriginal(false) }}>
          <DialogContent size="confirm">
            <DialogHeader>
              <DialogTitle>{t('negates_original_title')}</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">
              {t('negates_original_body', { voucher: formatVoucher(entry) })}
            </p>
            <DialogFooter>
              {dialogFailure ? (
                <DialogFailure>{dialogFailure}</DialogFailure>
              ) : (
                <DialogConsequence>{t('correction_pair_consequence', { voucher: formatVoucher(entry) })}</DialogConsequence>
              )}
              <Button variant="ghost" onClick={() => setNegatesOriginal(false)} disabled={isSubmitting}>
                {t('negates_original_cancel')}
              </Button>
              <Button
                onClick={() => { setNegatesOriginal(false); void handleSubmit({ ...lastFlags.current, sidesSwapped: true }) }}
                disabled={isSubmitting}
              >
                {t('negates_original_confirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>

      <VoucherWarningsDialog
        warnings={voucherWarnings}
        processing={isSubmitting}
        onCancel={() => setVoucherWarnings(null)}
        onConfirm={() => {
          const codes = (voucherWarnings ?? []).map((w) => w.code)
          setVoucherWarnings(null)
          void handleSubmit({ ...lastFlags.current, acknowledgedWarnings: codes })
        }}
      />

      {/* Nested on purpose: closing this one (Esc, click-outside, Avbryt) must
          leave the half-filled ändringsverifikation behind it untouched. */}
      <AddAccountDialog
        open={creatingAccountForLine != null}
        onOpenChange={(next) => {
          if (!next) closeCreateAccount()
        }}
        onCreated={handleAccountCreated}
        {...splitCreateAccountPrefill(createAccountPrefill)}
      />
    </Dialog>
  )
}
