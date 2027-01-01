'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { newClientHref } from '@/lib/clients/annual-client'

/**
 * The "Nytt klientbolag" confirm (WL-15, design convention 10): states that
 * the company is added to the byrå's agreement (+1 on the monthly invoice)
 * BEFORE routing into today's company creation flow with the explicit byrå
 * team binding (/companies/new-client). Shared by every entry point (the
 * cockpit header button, the sidebar user menu) so none of them can skip the
 * confirm. Callers render it only for byrå owner/admin;
 * the page and the create RPC enforce the same gate.
 *
 * It also asks which type of client the company is, ongoing or year-end
 * (årskund): a label the client list shows and changes afterwards.
 */
export default function NewClientCompanyDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <NewClientCompanyQuestion onCancel={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

/**
 * A component of its own, mounted only while the dialog is open: the dialog
 * stays in the page between openings, and a choice that was cancelled must not
 * mark the next client.
 */
function NewClientCompanyQuestion({ onCancel }: { onCancel: () => void }) {
  const t = useTranslations('clients')
  const router = useRouter()
  const [navigating, setNavigating] = useState(false)
  const [annual, setAnnual] = useState(false)

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('new_client_company')}</DialogTitle>
        <DialogDescription>{t('added_to_agreement')}</DialogDescription>
      </DialogHeader>
      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">{t('type_label')}</p>
        <SegmentedControl
          aria-label={t('type_label')}
          value={annual ? 'annual' : 'ongoing'}
          onChange={(value) => setAnnual(value === 'annual')}
          options={[
            { value: 'ongoing', label: t('type_ongoing') },
            { value: 'annual', label: t('type_annual') },
          ]}
        />
        <p className="text-xs text-muted-foreground">{annual ? t('type_annual_help') : t('type_ongoing_help')}</p>
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onCancel} disabled={navigating}>
          {t('cancel')}
        </Button>
        <Button
          disabled={navigating}
          onClick={() => {
            setNavigating(true)
            router.push(newClientHref(annual))
          }}
        >
          {t('continue')}
        </Button>
      </DialogFooter>
    </>
  )
}
