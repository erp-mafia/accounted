'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { HelpPopover } from '@/components/ui/help-popover'
import { useToast } from '@/components/ui/use-toast'
import { BankMark } from '@/components/banks/BankMark'
import { fetchCompanyVerification, fetchPaymentsAvailability, startCompanyVerification } from '@/components/payments/payments-client'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { notifyBankSyncUpdated } from '@/lib/transactions/bank-sync-signal'
import { FlowHelp, FlowSteps, flowPosition, flowShowsBankMark, flowTitle } from './BankConnectSteps'
import { closeOutcome } from './connect-flow-reducer'
import { offersFileImport } from './flow-steps'
import { fetchOpenPaymentsOverview, sessionOpenPaymentsApi, type ConnectionView } from './open-payments-client'
import { useBankConnectController, type BankConnectBackend } from './use-bank-connect-controller'
import { resumeFlowUrl, verificationMailto } from './verification-mail'
import { useOpenPaymentsAvailability } from './use-open-payments-availability'
import type { BankConnectFlow, BankConnectSession } from './use-bank-connect-flow'

interface BankConnectDialogProps {
  flow: BankConnectFlow
  /** Called once per dialog when the connection is live (accounts chosen, first sync run, running on, or attempted). */
  onConnected?: (connection: ConnectionView, sync: { imported: number } | null) => void
  /** Opens the bank file import offered under a refusal; the page itself when absent. */
  onImportFile?: () => void
  /** The dialog is closed, and a half-made connection it removes is removed: what is stored can be read again. */
  onClosed?: () => void
}

/**
 * Koppla banken: the one dialog for a new Open Payments connection, a switch
 * from Enable Banking and a renewal. Rendered once per surface next to the
 * `useBankConnectFlow()` that opens it; a new session key gives a clean state.
 * A bank that signs on its own page takes the top window there and comes
 * back to the surface's page, which reopens the dialog in resume mode
 * (use-bank-connect-resume.ts). The flow itself (use-bank-connect-controller.ts,
 * BankConnectSteps.tsx) is shared with the signatory page under /koppla/[token].
 */
export function BankConnectDialog({ flow, ...callbacks }: BankConnectDialogProps) {
  if (!flow.session) return null
  return <BankConnectDialogInner key={flow.session.key} session={flow.session} onClose={flow.close} {...callbacks} />
}

/**
 * The session doors: the bank calls under /api/bank/open-payments, the
 * payments verification under /api/payments, and the signer on file as the
 * bank feed's overview answers it (the payments availability's signer_known
 * stands in until it lands).
 */
function sessionBackend(): BankConnectBackend {
  return {
    bank: sessionOpenPaymentsApi,
    payments: {
      async probe() {
        const availability = await fetchPaymentsAvailability()
        if (!availability.available) return { offered: false, verification: null }
        try {
          const verification = await fetchCompanyVerification()
          return { offered: verification.status !== 'valid', verification }
        } catch {
          // no verification read: verification is offered, the server checks it again
          return { offered: true, verification: null }
        }
      },
      fetchVerification: fetchCompanyVerification,
      startVerification: startCompanyVerification,
    },
    watchSignerKnown(onAnswer) {
      let cancelled = false
      let overviewAnswered = false
      fetchOpenPaymentsOverview()
        .then((overview) => {
          if (cancelled) return
          overviewAnswered = true
          onAnswer(overview.signer_known)
        })
        .catch(() => {
          // The payments availability's answer stands.
        })
      fetchPaymentsAvailability()
        .then((availability) => {
          if (!cancelled && !overviewAnswered) onAnswer(availability.signer_known)
        })
        .catch(() => {}) // no answer from either read: signer_known stays as the dialog started
      return () => {
        cancelled = true
      }
    },
  }
}

function BankConnectDialogInner({ session, onClose: dismiss, onConnected, onImportFile, onClosed }: { session: BankConnectSession; onClose: () => void } & Omit<BankConnectDialogProps, 'flow'>) {
  const t = useTranslations('bank_connect')
  const { toast } = useToast()
  const router = useRouter()
  const company = useCompanyOptional()?.company ?? null
  const availability = useOpenPaymentsAvailability()
  const [confirmClose, setConfirmClose] = useState(false)
  const backend = useMemo(() => sessionBackend(), [])
  const banks = availability.banks
  const banksFailed = availability.status === 'unavailable'
  const soleTrader = company ? usesPersonnummerAsOrgNumber(company.entity_type) : false
  const controller = useBankConnectController({
    session,
    backend,
    banks,
    banksFailed,
    soleTrader,
    onConnected: (connection, sync) => {
      // The connection is live: tell the surfaces that show bank state, once.
      notifyBankSyncUpdated()
      void invalidateReferenceData(['ref:cash-accounts', 'ref:accounts'])
      onConnected?.(connection, sync)
    },
  })
  const { state } = controller

  function sendToSignatory() {
    void controller.openVerification('mail', (url) => {
      window.location.href = verificationMailto({
        subject: t('mail_subject'),
        lines: [t('mail_line_1', { company: company?.name ?? '' }), t('mail_line_2')],
        url,
      })
    })
  }

  // For whoever has no mail client at hand: the same hand-off as a copied
  // link, to paste into a chat or a text to the firmatecknare.
  function copyForSignatory() {
    void controller.openVerification('copy', async (url) => {
      try {
        await navigator.clipboard.writeText(url)
        toast({ title: t('link_copied_title'), description: t('link_copied') })
      } catch {
        toast({ title: t('link_copy_failed_title'), variant: 'destructive' })
      }
    })
  }

  async function copyReminder() {
    if (!state.connectionId) return
    try {
      await navigator.clipboard.writeText(resumeFlowUrl(window.location.origin, state.connectionId))
      toast({ title: t('reminder_copied_title'), description: t('reminder_copied') })
    } catch {
      toast({ title: t('reminder_copy_failed_title'), variant: 'destructive' })
    }
  }

  function onClose() {
    dismiss()
    onClosed?.()
  }

  function requestClose() {
    const outcome = closeOutcome(state)
    if (outcome === 'confirm') {
      setConfirmClose(true)
      return
    }
    // A refused BankID closes at once; its half-made connection is removed behind the close.
    if (outcome === 'remove') {
      void controller.abandon().then(() => onClosed?.())
      dismiss()
      return
    }
    onClose()
  }

  async function abandon() {
    await controller.abandon()
    onClose()
  }

  // A bank the new connection does not reach yet still reads through Enable
  // Banking: its panel on the bank settings page.
  const earlierConnection = ENABLED_EXTENSION_IDS.has('enable-banking')
    ? () => {
        onClose()
        router.push('/settings/banking')
      }
    : undefined

  // Under a refusal, the way on is the bank file import: the flow closes as
  // Avbryt closes it there, and the import page opens.
  const importFile = offersFileImport(session.returnTo)
    ? () => {
        requestClose()
        if (onImportFile) onImportFile()
        else router.push('/import?mode=bank')
      }
    : undefined

  const position = flowPosition(state)
  const titleBank = controller.bankName
  const titleMark = flowShowsBankMark(state, titleBank)
  const title = flowTitle(state, titleBank, t)
  const cancelButton = (
    <Button variant="outline" onClick={requestClose}>
      {t('cancel')}
    </Button>
  )

  return (
    <>
      <Dialog open onOpenChange={(next) => !next && requestClose()}>
        {/* radixOpeningFocus: also a step of the onboarding journey, which
            keeps the opening it has. */}
        <DialogContent size="form" radixOpeningFocus>
          <DialogHeader>
            {position && (
              <p className="text-xs tabular-nums text-muted-foreground" data-ph-unmask="">
                {t('step_of', { n: position.n, total: position.total })}
              </p>
            )}
            <div className="flex items-center justify-center gap-2 sm:justify-start">
              {titleMark && <BankMark bankName={titleBank} size={24} />}
              <DialogTitle data-ph-mask={titleMark ? '' : undefined}>{title}</DialogTitle>
              {state.step !== 'done' && (
                <HelpPopover className="shrink-0">
                  <FlowHelp controller={controller} />
                </HelpPopover>
              )}
            </div>
            <DialogDescription className="sr-only">{title}</DialogDescription>
          </DialogHeader>

          <FlowSteps
            controller={controller}
            session={session}
            banks={banks}
            banksFailed={banksFailed}
            onRetryBanks={availability.refresh}
            soleTrader={soleTrader}
            closeButton={cancelButton}
            onClose={onClose}
            onEarlierConnection={earlierConnection}
            onCopyReminder={copyReminder}
            onImportFile={importFile}
            onSendToSignatory={sendToSignatory}
            onCopyForSignatory={copyForSignatory}
          />
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmClose}
        onOpenChange={setConfirmClose}
        title={t('abort_title')}
        description={t(state.step === 'accounts' ? 'abort_description_accounts' : 'abort_description_bankid')}
        confirmLabel={t('abort_confirm')}
        cancelLabel={t('abort_keep')}
        destructive
        onConfirm={abandon}
      />
    </>
  )
}
