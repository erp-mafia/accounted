'use client'

import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { use } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure, useHeaderFailure } from '@/components/ui/row-failure'
import { Badge } from '@/components/ui/badge'
import { DetailSection, DefRow, DefEmpty } from '@/components/ui/detail-section'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import {
  UNDECRYPTABLE_PERSONAL_NUMBER_MASK,
  maskCustomerPersonalNumber,
} from '@/lib/customers/mask-personal-number'
import { AttnLine } from '@/components/ui/attn-line'
import { LoadError, NotFoundState } from '@/components/ui/empty-state'
import { PageHeader } from '@/components/ui/page-header'
import { DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { PageMoreItem, PageMoreMenu } from '@/components/ui/page-more-menu'
import { RecordAction, RecordHeader } from '@/components/ui/record-header'
import { EditCustomerDialog } from '@/components/customers/EditCustomerDialog'
import { CustomerMergeDialog } from '@/components/customers/CustomerMergeDialog'
import type { CustomerMergeResult } from '@/lib/customers/merge-customers'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { ArchiveBoxIcon, ArrowsPointingInIcon, ArrowUturnLeftIcon, EyeIcon, EyeSlashIcon, TrashIcon } from '@/components/icons'
import { useLocale } from 'next-intl'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage, getResponseErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { invoiceDisplayNumber } from '@/lib/invoices/display'
import { getCountryName } from '@/lib/vat/country-codes'
import type { Customer, CustomerType, InvoiceStatus } from '@/types'
import { DetailPageSkeleton } from '@/components/common/DetailPageSkeleton'
import { PartyFactsSection } from '@/components/parties/PartyFactsSection'
import { CustomerCollectionsExclusion } from '@/components/collections/CustomerCollectionsExclusion'
import { CustomerRemindersExclusion } from '@/components/reminders/CustomerRemindersExclusion'
import { CustomerAutogiroSection } from '@/components/invoices/autogiro/CustomerAutogiroSection'
import { usePartyDossier } from '@/components/parties/use-party-dossier'
import { CounterpartyRoleLink } from '@/components/parties/CounterpartyRoleLink'
import { fromRegistry, addressRowsFromRegistry, listSv } from '@/lib/parties/registry-summary'
import { invoiceRowStatus } from '@/lib/invoices/status-display'
import { newEditorHref } from '@/lib/invoices/editor/new-editor-params'
import { getDisplayTotal } from '@/lib/bookkeeping/invoice-rounding'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { postalPlaceLine } from '@/lib/invoices/postal-address'
import { parseSendWay } from '@/lib/invoices/send-order'
import { DIGITAL_MAILBOX_PROVIDER_NAMES } from '@/lib/digital-mailboxes/sending-status'

const CUSTOMER_TYPE_KEY: Record<CustomerType, string> = {
  individual: 'type_individual',
  swedish_business: 'type_swedish_business',
  eu_business: 'type_eu_business',
  non_eu_business: 'type_non_eu_business',
}

/**
 * The columns GET /api/customers/[id] selects from `invoices`. `status` is
 * the lifecycle column the invoice list and detail pages read for the paid
 * state; there is no payment_status column, and reading one here rendered
 * every invoice on the customer card as "Obetald" (crm #91).
 */
interface RelatedInvoice {
  id: string
  invoice_number: string | null
  /** A received self-billing invoice's number (its invoice_number is null by design). */
  external_invoice_number: string | null
  invoice_date: string
  due_date: string
  status: InvoiceStatus
  total: number
  currency: string
  /** The invoice's own öresavrundning choice; null follows the company setting. */
  ore_rounding: boolean | null
  /** The öresavrundning the last partial credit note of an invoice takes back; null on every other row. */
  credited_ore_rounding: number | null
  remaining_amount: number | null
  paid_at: string | null
  document_type: string | null
  credited_invoice_id: string | null
  is_self_billed: boolean | null
  quote_status: string | null
  valid_until: string | null
}

interface CustomerWithRelations extends Customer {
  invoices: RelatedInvoice[]
  /** Set while the card is archived: out of the customer list and the pickers. */
  archived_at?: string | null
}

export default function CustomerDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = use(params)
  const router = useRouter()
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const t = useTranslations('customer_detail')
  const tCustomers = useTranslations('customers')
  const tParties = useTranslations('parties')
  const tInvoices = useTranslations('invoices')
  const tCommon = useTranslations('common')
  const tWays = useTranslations('invoice_send_order')
  // The Swedish calendar day the invoices' overdue line reads (lib/invoices/overdue.ts).
  const today = todayIsoStockholm()
  // The company's öresavrundning, for an invoice without a choice of its own.
  const { settings: companySettings } = useCompanySettings()
  const errorLocale = useLocale() as ErrorLocale
  const [customer, setCustomer] = useState<CustomerWithRelations | null>(null)
  const partyId = customer && customer.customer_type !== 'individual' ? ((customer as { party_id?: string | null }).party_id ?? null) : null
  const party = usePartyDossier(partyId)
  const registryAddress = party.registry?.contact.address ? addressRowsFromRegistry(party.registry.contact.address) : null
  // Which contact fields carry what the register said: one note for the
  // section, not a tag under every row.
  const registryFields = [
    fromRegistry(customer?.email, party.registry?.contact.email) ? tParties('fact_email') : null,
    fromRegistry(customer?.phone, party.registry?.contact.phone) ? tParties('fact_phone') : null,
    !!registryAddress && fromRegistry(customer?.address_line1, registryAddress.address_line1) && fromRegistry(customer?.city, registryAddress.city) ? tParties('facts_address_short') : null,
    fromRegistry(customer?.vat_number, party.registry?.vat_number) ? tParties('fact_vat') : null,
  ].filter((x): x is string => !!x)
  const registryNote = registryFields.length ? (
    <p className="pt-2 text-xs text-muted-foreground">{tParties('facts_contact_from_registry', { fields: listSv(registryFields, tParties('facts_list_and')) })}</p>
  ) : null
  const [isLoading, setIsLoading] = useState(true)
  // The last read failed. With no customer on screen the page says so in
  // place of it; a customer already on screen stays, with one line above.
  // A customer that does not exist (404) is not a failure to retry.
  const [loadFailed, setLoadFailed] = useState(false)
  const [notFound, setNotFound] = useState(false)
  const [isEditOpen, setIsEditOpen] = useState(false)
  const [isMergeOpen, setIsMergeOpen] = useState(false)
  const [isArchiving, setIsArchiving] = useState(false)
  // Arkivera / Återställ in the bar say a failure under the bar; Ångra pressed
  // in the done toast says it in a toast, where it was pressed.
  const headerFailure = useHeaderFailure()
  // Full personnummer, fetched on demand and held only for this view. Cleared
  // whenever the customer is refetched so it can never outlive the row it
  // belongs to.
  const [revealedPersonalNumber, setRevealedPersonalNumber] = useState<string | null>(null)
  const [isRevealing, setIsRevealing] = useState(false)
  // A reveal that failed says so under the personal number (RowFailure), never in a toast.
  const [revealFailure, setRevealFailure] = useState<string | null>(null)
  const { dialogProps: confirmDialogProps, confirm: confirmAction } = useDestructiveConfirm()

  const isUnreadablePersonalNumber =
    customer?.personal_number === UNDECRYPTABLE_PERSONAL_NUMBER_MASK

  async function togglePersonalNumber() {
    if (revealedPersonalNumber) {
      setRevealedPersonalNumber(null)
      return
    }
    setRevealFailure(null)
    setIsRevealing(true)
    try {
      const response = await fetch(`/api/customers/${id}/personal-number`)
      const result = await response.json()
      if (!response.ok) {
        setRevealFailure(`${t('personal_number_reveal_failed_title')}: ${getErrorMessage(result, { context: 'customer', locale: errorLocale })}`)
        return
      }
      setRevealedPersonalNumber(result.data.personal_number)
    } catch {
      setRevealFailure(`${t('personal_number_reveal_failed_title')}: ${t('retry')}`)
    } finally {
      setIsRevealing(false)
    }
  }

  useEffect(() => {
    fetchCustomer()
  }, [id])

  async function fetchCustomer() {
    // The skeleton is for the first load and for another customer. A refetch
    // after an edit, an archive or restore, a merge or a party fact
    // reconciles behind the card on screen, as the invoice page does.
    if (!customer || customer.id !== id) setIsLoading(true)
    setRevealedPersonalNumber(null)
    try {
      const response = await fetch(`/api/customers/${id}`)
      if (response.status === 404) {
        setNotFound(true)
        return
      }
      if (!response.ok) {
        throw new Error('Load failed')
      }
      const { data } = await response.json()
      setCustomer(data)
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    } finally {
      setIsLoading(false)
    }
  }

  async function undoMerge(result: CustomerMergeResult) {
    for (const card of result.merged) {
      if (!card.merge_id) continue
      const response = await fetch('/api/customers/merge/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ merge_id: card.merge_id }),
      })
      if (!response.ok) {
        toast({
          title: t('merge_undo_failed_title'),
          description: await getResponseErrorMessage(response, 'customer', errorLocale),
          variant: 'destructive',
        })
        return
      }
    }
    void invalidateReferenceData('ref:customers')
    if (result.survivor.customer_id !== id) router.push(`/customers/${id}`)
    else fetchCustomer()
  }

  function handleMerged(result: CustomerMergeResult) {
    setIsMergeOpen(false)
    void invalidateReferenceData('ref:customers')
    toast({
      title: t('merged_title'),
      description: t('merged_description', { count: result.totals.invoices, survivor: result.survivor.name }),
      action: (
        <ToastAction altText={tCommon('undo')} onClick={() => void undoMerge(result)}>
          {tCommon('undo')}
        </ToastAction>
      ),
    })
    // This card was folded into the other one: show the one that stays.
    if (result.survivor.customer_id !== id) router.push(`/customers/${result.survivor.customer_id}`)
    else fetchCustomer()
  }

  // Arkivera / Återställ (POST and DELETE /api/customers/[id]/archive): the
  // card stays open, with Ångra in the toast and Återställ in the bar.
  async function setArchived(archived: boolean, { undo = false } = {}) {
    if (!customer) return
    const title = archived ? t('archive_failed_title') : t('restore_failed_title')
    const fail = (reason: string) =>
      undo ? toast({ title, description: reason, variant: 'destructive' }) : headerFailure.fail(`${title}: ${reason}`)
    setIsArchiving(true)
    headerFailure.clear()
    try {
      const response = await fetch(`/api/customers/${id}/archive`, { method: archived ? 'POST' : 'DELETE' })
      if (!response.ok) {
        fail(await getResponseErrorMessage(response, 'customer', errorLocale))
        return
      }
      void invalidateReferenceData('ref:customers')
      if (!undo) {
        toast({
          title: archived ? t('archived_title') : t('restored_title'),
          description: archived ? t('archived_description') : customer.name,
          action: archived ? (
            <ToastAction altText={tCommon('undo')} onClick={() => void setArchived(false, { undo: true })}>
              {tCommon('undo')}
            </ToastAction>
          ) : undefined,
        })
      }
      await fetchCustomer()
    } catch {
      fail(t('retry'))
    } finally {
      setIsArchiving(false)
    }
  }

  async function handleDelete() {
    if (!customer) return
    // The action runs inside the confirm: a refusal stays there, said in its footer.
    await confirmAction(
      {
        title: t('delete_confirm_title', { name: customer.name }),
        description: t('delete_confirm_description'),
        confirmLabel: t('delete_confirm_label'),
        variant: 'destructive',
      },
      async () => {
        try {
          const response = await fetch(`/api/customers/${id}`, {
            method: 'DELETE',
          })

          if (!response.ok) {
            // A refusal says why and what to do first (drafts to delete, invoices
            // that keep the customer): show it instead of a bare "try again".
            return `${t('delete_failed_title')}: ${await getResponseErrorMessage(response, 'customer', errorLocale)}`
          }

          toast({
            title: t('deleted_title'),
            description: customer.name,
          })
          void invalidateReferenceData('ref:customers')
          router.push('/customers')
        } catch {
          // Not swallowed: the confirm stays open and says it in its footer.
          return `${t('delete_failed_title')}: ${t('retry')}`
        }
      },
    )
  }

  if (isLoading) {
    return <DetailPageSkeleton layout="register" />
  }

  if (!customer) {
    if (!loadFailed && !notFound) return null
    return (
      <div className="space-y-8">
        <PageHeader title={tCustomers('title')} />
        {notFound ? (
          <NotFoundState title={t('not_found')} backHref="/customers" backLabel={t('back')} />
        ) : (
          <LoadError title={t('load_failed_title')} onRetry={() => void fetchCustomer()} />
        )}
      </div>
    )
  }

  // Skickas som: the way this customer's invoices go out first; none = the company's order.
  const sendWay = parseSendWay(customer.invoice_send_way)

  return (
    <div className="space-y-8 stagger-enter">
      {/* Header: serif name over a quiet type kicker, quiet actions right */}
      <div>
        <RecordHeader
          parent={{ label: tCustomers('title'), href: '/customers' }}
          title={customer.name}
          facts={
            customer.archived_at
              ? `${t(CUSTOMER_TYPE_KEY[customer.customer_type])} · ${t('archived_fact', { date: formatDate(customer.archived_at) })}`
              : t(CUSTOMER_TYPE_KEY[customer.customer_type])
          }
          actions={<>
            <RecordAction canWrite={canWrite} lockedTitle={t('viewer_disabled_tooltip')} onClick={() => setIsEditOpen(true)}>{t('edit')}</RecordAction>
            <PageMoreMenu loading={isArchiving}>
              <PageMoreItem canWrite={canWrite} onSelect={() => setIsMergeOpen(true)} title={t('merge_tooltip')} icon={<ArrowsPointingInIcon className="h-4 w-4" />}>{t('merge')}</PageMoreItem>
              {customer.archived_at ? (
                <PageMoreItem canWrite={canWrite} onSelect={() => void setArchived(false)} title={t('restore_tooltip')} icon={<ArrowUturnLeftIcon className="h-4 w-4" />}>{t('restore')}</PageMoreItem>
              ) : (
                <PageMoreItem canWrite={canWrite} onSelect={() => void setArchived(true)} title={t('archive_tooltip')} icon={<ArchiveBoxIcon className="h-4 w-4" />}>{t('archive')}</PageMoreItem>
              )}
              <DropdownMenuSeparator />
              <PageMoreItem canWrite={canWrite} onSelect={handleDelete} destructive icon={<TrashIcon className="h-4 w-4" />}>{t('delete')}</PageMoreItem>
            </PageMoreMenu>
          </>}
          failure={headerFailure.failure}
        />
      </div>

      {loadFailed && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void fetchCustomer() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}

      {/* The invoices fill the left; the facts sit in a capped column on the
          right (V7 register detail: label-value rows do not stretch). Below
          lg the facts come first, as in the markup. */}
      {/* Contact, then invoices, then the settings whose reads come later: on a
          phone those stood above the invoices and pushed them down 110px. On a
          wide screen they keep their place under the contact details. */}
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_380px] lg:grid-rows-[auto_1fr] lg:items-start lg:gap-x-12">
      <div className="min-w-0 space-y-8 lg:col-start-2 lg:row-start-1">
      {/* Empty optional rows are left out rather than drawn as "–". The
          e-mail row stays: without it an invoice cannot be e-mailed. */}
      <DetailSection kicker={t('section_contact')}>
        {customer.contact_person && (
          <DefRow label={t('def_contact_person')}>{customer.contact_person}</DefRow>
        )}
        <DefRow label={t('def_email')}>
          {customer.email ? (
            <a href={`mailto:${customer.email}`} className="break-all hover:underline">
              {customer.email}
            </a>
          ) : (
            <DefEmpty />
          )}
        </DefRow>
        {customer.phone && <DefRow label={t('def_phone')}>{customer.phone}</DefRow>}
        {(customer.address_line1 || customer.city) && (
          <DefRow label={t('def_address')}>
            <div>
              {customer.address_line1 && <p>{customer.address_line1}</p>}
              {customer.address_line2 && <p>{customer.address_line2}</p>}
              {postalPlaceLine(customer) && <p>{postalPlaceLine(customer)}</p>}
              {customer.country && <p>{getCountryName(customer.country, errorLocale)}</p>}
            </div>
          </DefRow>
        )}
        {registryNote}
      </DetailSection>

      {partyId && party.dossier ? (
        <PartyFactsSection
          partyId={partyId}
          rowName={customer.name}
          canWrite={canWrite}
          dossier={party.dossier}
          registry={party.registry}
          scbEnabled={party.scbEnabled}
          onChanged={async () => {
            await party.reload()
            await fetchCustomer()
          }}
        />
      ) : null}
      {partyId && party.dossier ? <CounterpartyRoleLink partyId={partyId} dossier={party.dossier} role="customer" /> : null}

      <DetailSection kicker={t('section_business')}>
        {customer.customer_number && (
          <DefRow label={t('def_customer_number')}>{customer.customer_number}</DefRow>
        )}
        {customer.customer_type !== 'individual' && (
          <DefRow label={t('def_org_number')}>
            {customer.org_number ? (
              <span className="tabular-nums">{customer.org_number}</span>
            ) : (
              <DefEmpty />
            )}
          </DefRow>
        )}
        {customer.customer_type === 'individual' && (customer.personal_number || customer.org_number) && (
          <DefRow label={t('def_personal_number')}>
            <span className="tabular-nums">
              {revealedPersonalNumber ??
                maskCustomerPersonalNumber(customer.personal_number || customer.org_number)}
            </span>
            {/* Viewers keep the mask: the endpoint refuses them anyway. */}
            {canWrite && customer.personal_number && !isUnreadablePersonalNumber && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="ml-1 -my-2 align-middle"
                onClick={togglePersonalNumber}
                loading={isRevealing}
                aria-label={revealedPersonalNumber ? t('personal_number_hide') : t('personal_number_show')}
                title={revealedPersonalNumber ? t('personal_number_hide') : t('personal_number_show')}
              >
                {isRevealing ? null : revealedPersonalNumber ? (
                  <EyeSlashIcon className="h-4 w-4" />
                ) : (
                  <EyeIcon className="h-4 w-4" />
                )}
              </Button>
            )}
            <RowFailure className="mt-1">{revealFailure}</RowFailure>
            {isUnreadablePersonalNumber && !loadFailed && (
              <AttnLine
                className="mt-1"
                action={canWrite ? { label: t('personal_number_unreadable_action'), onClick: () => setIsEditOpen(true) } : undefined}
              >
                {t('personal_number_unreadable')}
              </AttnLine>
            )}
          </DefRow>
        )}
        {customer.vat_number && (
          <DefRow label={t('def_vat')}>
            <span className="inline-flex flex-wrap items-center gap-2">
              {customer.vat_number}
              {customer.vat_number_validated && (
                <span className="text-xs text-muted-foreground">{t('verified')}</span>
              )}
            </span>
          </DefRow>
        )}
        {customer.services_supplied_abroad && (
          <DefRow label={t('def_services_abroad')}>{t('services_abroad_value')}</DefRow>
        )}
        <DefRow label={t('def_payment_terms')}>
          {t('payment_terms_value', { days: customer.default_payment_terms ?? 30 })}
        </DefRow>
        {customer.invoice_reference && (
          <DefRow label={t('def_invoice_reference')}>{customer.invoice_reference}</DefRow>
        )}
        {customer.invoice_marking && (
          <DefRow label={t('def_invoice_marking')}>{customer.invoice_marking}</DefRow>
        )}
        {sendWay && (
          <DefRow label={t('def_send_way')}>
            {sendWay === 'peppol'
              ? tWays('way_peppol')
              : sendWay === 'email'
                ? tWays('way_email')
                : DIGITAL_MAILBOX_PROVIDER_NAMES[sendWay]}
          </DefRow>
        )}
        {customer.peppol_id && (
          <DefRow label={t('def_peppol_id')}>
            <span className="tabular-nums">{customer.peppol_id}</span>
          </DefRow>
        )}
      </DetailSection>

      </div>
      <div className="min-w-0 space-y-8 lg:col-start-1 lg:row-span-2 lg:row-start-1">
      <DetailSection
        kicker={t('section_invoices')}
        aside={
          // The count, and the quiet way to start an invoice for this
          // customer, as the supplier card has (the editor reads ?customer=).
          // An archived card is out of the editor's customer list.
          customer.invoices?.length > 0 || (canWrite && !customer.archived_at) ? (
            <span className="flex items-baseline gap-3">
              {customer.invoices?.length > 0 && (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t('invoice_count', { count: customer.invoices.length })}
                </span>
              )}
              {canWrite && !customer.archived_at && (
                <Link href={newEditorHref({ customerId: customer.id })} className={QUIET_LINK_CLASS}>
                  {t('new_invoice')}
                </Link>
              )}
            </span>
          ) : undefined
        }
      >
        {customer.invoices?.length > 0 ? (
          <div className="divide-y-hairline">
            {customer.invoices.map((invoice) => {
              // The same status line as the invoice list (lib/invoices/status-display.ts):
              // overdue follows the due date, a credit note and an unsent number say so.
              const statusDisplay = invoiceRowStatus(invoice, today)
              const statusValues =
                statusDisplay.values && 'date' in statusDisplay.values
                  ? { date: formatDate(statusDisplay.values.date) }
                  : statusDisplay.values
              const statusLabel = statusDisplay.labelKey ? tInvoices(statusDisplay.labelKey, statusValues) : invoice.status
              // The amount the invoice list prints (lib/bookkeeping/invoice-rounding.ts): öresavrundning applied.
              const displayedTotal = getDisplayTotal(
                { ...invoice, total: Number(invoice.total) },
                companySettings,
              ).displayed
              return (
                <Link
                  key={invoice.id}
                  href={`/invoices/${invoice.id}`}
                  className="flex items-center gap-3 py-3 text-sm transition-colors duration-150 hover:bg-secondary/35"
                >
                  <span
                    className={cn(
                      'min-w-0 truncate',
                      !invoice.invoice_number && !invoice.external_invoice_number && 'italic text-muted-foreground',
                    )}
                  >
                    {invoiceDisplayNumber(invoice)}
                  </span>
                  <span className="text-muted-foreground tabular-nums">
                    {formatDate(invoice.invoice_date)}
                  </span>
                  <span className="ml-auto tabular-nums">
                    {formatCurrency(displayedTotal, invoice.currency)}
                  </span>
                  {/* Chips mark exceptions: sent and paid render as muted text. */}
                  {statusDisplay.chip ? (
                    <Badge variant={statusDisplay.chip}>{statusLabel}</Badge>
                  ) : (
                    <span className="min-w-14 text-right text-xs text-muted-foreground">{statusLabel}</span>
                  )}
                </Link>
              )
            })}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t('no_invoices')}</p>
        )}
      </DetailSection>
      </div>

      <div className="min-w-0 space-y-8 lg:col-start-2 lg:row-start-2">
      <CustomerCollectionsExclusion
        customerId={customer.id}
        excluded={customer.collections_excluded === true}
        canWrite={canWrite}
        onSaved={(excluded) => setCustomer((current) => (current ? { ...current, collections_excluded: excluded } : current))}
      />

      <CustomerRemindersExclusion
        customerId={customer.id}
        excluded={customer.reminders_excluded === true}
        canWrite={canWrite}
        onSaved={(excluded) => setCustomer((current) => (current ? { ...current, reminders_excluded: excluded } : current))}
      />

      <CustomerAutogiroSection customerId={customer.id} canWrite={canWrite} />

      {customer.notes && (
        <DetailSection kicker={t('section_notes')}>
          <p className="text-sm text-muted-foreground whitespace-pre-wrap">{customer.notes}</p>
        </DetailSection>
      )}
      </div>
      </div>

      <DestructiveConfirmDialog {...confirmDialogProps} />

      {isMergeOpen ? (
        <CustomerMergeDialog
          open
          onOpenChange={setIsMergeOpen}
          subject={{ id: customer.id, name: customer.name, customer_number: customer.customer_number }}
          onMerged={handleMerged}
        />
      ) : null}

      <EditCustomerDialog
        customerId={id}
        open={isEditOpen}
        onOpenChange={setIsEditOpen}
        onSaved={() => void fetchCustomer()}
      />
    </div>
  )
}
