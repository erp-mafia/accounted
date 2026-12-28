'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import CustomerForm from '@/components/customers/CustomerForm'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  holdEscapeWhileUnsaved,
  useEditedSinceOpen,
  useDialogFailure,
} from '@/components/ui/dialog'
import { LoadError } from '@/components/ui/empty-state'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { customerFormInitialData } from '@/lib/customers/customer-form-initial-data'
import { getErrorMessage, getResponseErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { fetchCustomer } from '@/lib/reference-data/fetchers'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import type { CreateCustomerInput, Customer } from '@/types'

interface EditCustomerDialogProps {
  customerId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** After a save, with the card as saved: the dialog has closed, the cached register is refreshed next. */
  onSaved?: (saved: Customer) => void
}

/**
 * The customer card's edit dialog, for every place a card is edited from (the
 * customer page, the invoice editor, the credit note). Each opening reads the
 * full row by id, never a list row a host happens to hold: the form saves
 * every field, so a column missing from its starting values would be cleared
 * (lib/customers/customer-form-initial-data.ts).
 *
 * The X always closes it. Esc and a click beside it close it only until
 * something is changed (useEditedSinceOpen: the form opens filled, so
 * "has content" cannot tell), the convention of the other form dialogs.
 */
export function EditCustomerDialog({ customerId, open, onOpenChange, onSaved }: EditCustomerDialogProps) {
  const t = useTranslations('customer_detail')
  const { edited, editProps } = useEditedSinceOpen()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="wide"
        onEscapeKeyDown={(e) => holdEscapeWhileUnsaved(e, edited())}
        onInteractOutside={(e) => {
          if (edited()) e.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('edit_dialog_title')}</DialogTitle>
        </DialogHeader>
        {/* Mounted only while the dialog is open, and once per customer, so it
            starts empty every time and never saves one card's values to another. */}
        <div className="contents" {...editProps}>
          <EditCustomerBody
            key={customerId}
            customerId={customerId}
            onClose={() => onOpenChange(false)}
            onSaved={onSaved}
          />
        </div>
      </DialogContent>
    </Dialog>
  )
}

function EditCustomerBody({
  customerId,
  onClose,
  onSaved,
}: {
  customerId: string
  onClose: () => void
  onSaved?: (saved: Customer) => void
}) {
  const t = useTranslations('customer_detail')
  const tCommon = useTranslations('common')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [customer, setCustomer] = useState<Customer | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [isUpdating, setIsUpdating] = useState(false)
  // A refused save says so beside the form's Spara (FormSubmitRow), never in
  // a toast; the body mounts per opening, so no open flag.
  const [failure, fail] = useDialogFailure()

  useEffect(() => {
    let cancelled = false
    fetchCustomer(customerId)
      .then((row) => {
        if (cancelled) return
        if (row) setCustomer(row)
        else setLoadFailed(true)
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [customerId, loadAttempt])

  async function handleUpdate(data: CreateCustomerInput) {
    fail(null)
    setIsUpdating(true)
    try {
      const response = await fetch(`/api/customers/${encodeURIComponent(customerId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })

      if (!response.ok) {
        // The server's sentence says why (a duplicate org number, a field it
        // refused), not only that it failed.
        fail(`${t('update_failed_title')}: ${await getResponseErrorMessage(response, 'customer', errorLocale)}`)
        return
      }
      const { data: saved } = (await response.json()) as { data: Customer }

      toast({
        title: t('updated_title'),
        description: data.name,
      })
      onClose()
      onSaved?.(saved)
      // Every customer picker reads the cached register: refresh it now.
      void invalidateReferenceData('ref:customers')
    } catch (error) {
      fail(`${t('update_failed_title')}: ${getErrorMessage(error, { context: 'customer', locale: errorLocale, fallback: t('retry') })}`)
    } finally {
      setIsUpdating(false)
    }
  }

  if (customer) {
    return <CustomerForm onSubmit={handleUpdate} isLoading={isUpdating} initialData={customerFormInitialData(customer)} failure={failure} />
  }
  if (loadFailed) {
    return (
      <LoadError
        title={t('load_failed_title')}
        onRetry={() => {
          setLoadFailed(false)
          setLoadAttempt((n) => n + 1)
        }}
      />
    )
  }
  return (
    <LateReveal className="space-y-4 py-2" role="status" aria-label={tCommon('loading')}>
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-24 w-full" />
    </LateReveal>
  )
}
