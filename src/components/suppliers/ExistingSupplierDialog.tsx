'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'

export interface ExistingSupplier {
  id: string
  name: string
}

/** The card a refused POST /api/suppliers names, or null when it was refused for anything else. */
export function existingSupplierOf(body: unknown): ExistingSupplier | null {
  const error = (body as { error?: { code?: unknown; details?: { existing_supplier?: ExistingSupplier } } } | null)?.error
  return error?.code === 'SUPPLIER_DUPLICATE_ORG_NUMBER' ? (error.details?.existing_supplier ?? null) : null
}

/**
 * The org number of a new supplier already has a card (createSupplier,
 * lib/suppliers/create-supplier.ts). Leads with that card; a second one is
 * the quiet way on, for the supplier that needs two. Avbryt goes back to the
 * form, where the number can be corrected.
 */
export function ExistingSupplierDialog({
  existing,
  onClose,
  onUse,
  onCreateAnyway,
}: {
  /** The card that is there already; null closes the dialog. */
  existing: ExistingSupplier | null
  onClose: () => void
  onUse: (supplierId: string) => void | Promise<void>
  onCreateAnyway: () => void
}) {
  const t = useTranslations('form_supplier')
  // Kept while the dialog closes, so its title stays.
  const [shown, setShown] = useState(existing)
  if (existing && existing !== shown) setShown(existing)
  return (
    <ConfirmDialog
      open={existing !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t('exists_title', { name: shown?.name ?? '' })}
      description={t('exists_description')}
      confirmLabel={t('exists_use')}
      onConfirm={() => (existing ? onUse(existing.id) : undefined)}
      secondaryLabel={t('exists_create_anyway')}
      onSecondary={onCreateAnyway}
    />
  )
}
