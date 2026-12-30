'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { createClient } from '@/lib/supabase/client'
import { useCompany } from '@/contexts/CompanyContext'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import {
  buildInvoiceCopyInitial,
  canCopyInvoice,
  type InvoiceCopyInitial,
  type InvoiceCopySource,
} from '@/lib/invoices/copy-invoice'
import InvoiceEditor from '@/components/invoices/InvoiceEditor'
import { InvoiceEditorShellSkeleton } from '@/components/invoices/editor/InvoiceEditorShellSkeleton'
import { EmptyState } from '@/components/ui/empty-state'
import { DocumentCheckIcon, ExclamationTriangleIcon } from '@/components/icons'
import type { InvoiceDocumentType } from '@/types'
import { useViewerRedirect } from '@/components/ui/viewer-lock'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { INKORG_HREF } from '@/lib/inkorg/flag'
import { onlySelfBillingCustomerId } from '@/lib/invoices/self-billed-customer'
import { selfBilledFromReading, type SelfBilledInboxSource } from '@/components/invoices/editor/self-billed-reading'

/** What the Inkorg document a självfaktura is registered from turned out to be. */
type InboxLoad =
  | { itemId: string; status: 'ready'; item: InboxItemRow; onlyCustomerId: string | null }
  | { itemId: string; status: 'missing' }
  | { itemId: string; status: 'on_entry'; journalEntryId: string }

interface InboxItemRow {
  id: string
  document_id: string
  file_name: string | null
  extracted_data: Record<string, unknown> | null
  created_at: string
  email_received_at: string | null
}

interface Props {
  /** Copy from this invoice (the detail page's "Kopiera"). */
  copyFromId: string | null
  /** A received självfaktura ("Självfaktura" in the list's split button). */
  selfBilled: boolean
  /** The Inkorg document the självfaktura is registered from (PH 325). */
  inboxItemId: string | null
  /** Preselected document type ("Ny offert", "Ny proformafaktura"). */
  documentType: InvoiceDocumentType | null
  /** The customer a new document is for (a customer card's Ny faktura); an id from the address. */
  customerId?: string | null
}

/**
 * /invoices/new: the one-screen editor for a new document, empty or copied
 * from another invoice. It replaced the list's "Ny faktura" dialog; the copy
 * source is loaded here before the editor mounts with it.
 */
export default function NewInvoiceEditor({ copyFromId, selfBilled, inboxItemId, documentType, customerId = null }: Props) {
  const t = useTranslations('invoice_editor')
  const { company } = useCompany()
  const canWrite = useViewerRedirect(documentType === 'quote' ? '/quotes' : '/invoices')
  const supabase = useMemo(() => createClient(), [])
  const { settings: companySettings, isLoading: settingsLoading } = useCompanySettings()
  const fromInboxId = selfBilled ? inboxItemId : null
  const [inboxLoad, setInboxLoad] = useState<InboxLoad | null>(null)

  // A självfaktura registered from the Inkorg (PH 325): its document and its
  // reading, before the form mounts filled in from them, and who the earlier
  // ones came from, for a document that does not say. A document already on a
  // verifikat is registered, so the form does not open for it again.
  useEffect(() => {
    if (!fromInboxId) return
    if (!company?.id) return

    let cancelled = false
    const loadInboxItem = async () => {
      const [{ data, error }, onlyCustomerId] = await Promise.all([
        supabase
          .from('invoice_inbox_items')
          .select('id, document_id, extracted_data, created_at, email_received_at, document:document_attachments(file_name, journal_entry_id)')
          .eq('id', fromInboxId)
          .eq('company_id', company.id)
          .maybeSingle(),
        onlySelfBillingCustomerId(supabase, company.id),
      ])
      if (cancelled) return
      const row = data as (Omit<InboxItemRow, 'file_name' | 'document_id'> & {
        document_id: string | null
        document: { file_name: string | null; journal_entry_id: string | null } | Array<{ file_name: string | null; journal_entry_id: string | null }> | null
      }) | null
      const document = Array.isArray(row?.document) ? row?.document[0] ?? null : row?.document ?? null
      if (error || !row || !row.document_id || !document) {
        setInboxLoad({ itemId: fromInboxId, status: 'missing' })
      } else if (document.journal_entry_id) {
        setInboxLoad({ itemId: fromInboxId, status: 'on_entry', journalEntryId: document.journal_entry_id })
      } else {
        setInboxLoad({
          itemId: fromInboxId,
          status: 'ready',
          item: {
            id: row.id,
            document_id: row.document_id,
            file_name: document.file_name ?? null,
            extracted_data: row.extracted_data ?? null,
            created_at: row.created_at,
            email_received_at: row.email_received_at ?? null,
          },
          onlyCustomerId,
        })
      }
    }

    void loadInboxItem()

    return () => {
      cancelled = true
    }
  }, [company?.id, fromInboxId, supabase])

  // The rows follow the company's moms registration, so the form opens once
  // the settings row is read (a failed read counts as registered, as the
  // editor itself does).
  const fromInbox = useMemo<SelfBilledInboxSource | null>(() => {
    if (!fromInboxId || inboxLoad?.itemId !== fromInboxId || inboxLoad.status !== 'ready' || settingsLoading) return null
    const { item } = inboxLoad
    return {
      inboxItemId: item.id,
      documentId: item.document_id,
      fileName: item.file_name,
      values: selfBilledFromReading(item, { vatRegistered: companySettings?.vat_registered ?? true }),
      onlyCustomerId: inboxLoad.onlyCustomerId,
    }
  }, [companySettings?.vat_registered, fromInboxId, inboxLoad, settingsLoading])
  const [copyLoad, setCopyLoad] = useState<{
    sourceId: string | null
    initial: InvoiceCopyInitial | null
    failed: boolean
  }>({ sourceId: null, initial: null, failed: false })

  useEffect(() => {
    if (!copyFromId) return
    if (!company?.id) return

    let cancelled = false

    const loadCopySource = async () => {
      const { data, error } = await supabase
        .from('invoices')
        .select('*')
        .eq('id', copyFromId)
        .eq('company_id', company.id)
        .single()

      let items: Record<string, unknown>[] = []
      if (!error && data) {
        try {
          // invoice_items has NO company_id column: it is scoped through its
          // parent invoice. Filtering on it made PostgREST answer 42703, which
          // fetchAllRows rethrows, so the copy flow hit the "kunde inte
          // laddas" panel for EVERY company. Tenancy is unaffected: the
          // invoices lookup above already pins copyFromId to this company, and
          // the invoice_items RLS policy joins back to the parent invoice.
          items = await fetchAllRows<Record<string, unknown>>(({ from, to }) =>
            supabase
              .from('invoice_items')
              .select('*, article:articles(active)')
              .eq('invoice_id', copyFromId)
              .order('id', { ascending: true })
              .range(from, to),
          )
        } catch {
          if (!cancelled) setCopyLoad({ sourceId: copyFromId, initial: null, failed: true })
          return
        }
      }

      if (cancelled) return
      const source = data ? { ...data, items } : null
      if (error || !source || !canCopyInvoice(source)) {
        setCopyLoad({ sourceId: copyFromId, initial: null, failed: true })
        return
      }
      setCopyLoad({
        sourceId: copyFromId,
        initial: buildInvoiceCopyInitial(source as InvoiceCopySource),
        failed: false,
      })
    }

    void loadCopySource()

    return () => {
      cancelled = true
    }
  }, [company?.id, copyFromId, supabase])

  // A read-only member gets the list, never the editor.
  if (!canWrite) return null

  if (copyFromId) {
    const copyInitial = copyLoad.sourceId === copyFromId ? copyLoad.initial : null
    const copyLoadFailed = copyLoad.sourceId === copyFromId && copyLoad.failed
    if (copyLoadFailed) {
      // Full-bleed route: the editor owns its padding, so the state brings the
      // gutter. No retry: the source is gone or cannot be a template.
      return (
        <div className="px-4 pt-4 md:px-6">
          <EmptyState
            tone="error"
            icon={ExclamationTriangleIcon}
            title={t('copy_load_failed_title')}
            description={t('copy_load_failed_description')}
            secondaryActionLabel={t('back')}
            secondaryActionHref="/invoices"
          />
        </div>
      )
    }
    if (!copyInitial) return <InvoiceEditorShellSkeleton />
    return <InvoiceEditor key={copyFromId} mode="copy" initial={copyInitial} />
  }

  if (fromInboxId) {
    const load = inboxLoad?.itemId === fromInboxId ? inboxLoad : null
    if (load?.status === 'missing' || load?.status === 'on_entry') {
      return (
        <div className="px-4 pt-4 md:px-6">
          <EmptyState
            tone={load.status === 'missing' ? 'error' : undefined}
            icon={load.status === 'missing' ? ExclamationTriangleIcon : DocumentCheckIcon}
            title={load.status === 'missing' ? t('inbox_load_failed_title') : t('inbox_on_entry_title')}
            description={load.status === 'missing' ? t('inbox_load_failed_description') : t('inbox_on_entry_description')}
            actionLabel={load.status === 'on_entry' ? t('inbox_open_entry') : undefined}
            actionHref={load.status === 'on_entry' ? `/bookkeeping/${load.journalEntryId}` : undefined}
            secondaryActionLabel={t('back_to_inbox')}
            secondaryActionHref={INKORG_HREF}
          />
        </div>
      )
    }
    if (!fromInbox) return <InvoiceEditorShellSkeleton />
    return <InvoiceEditor key={fromInbox.inboxItemId} mode="create" initialSelfBilled selfBilledFromInbox={fromInbox} />
  }

  return (
    <InvoiceEditor
      mode="create"
      initialSelfBilled={selfBilled}
      initialDocumentType={documentType ?? undefined}
      initialCustomerId={customerId ?? undefined}
    />
  )
}
