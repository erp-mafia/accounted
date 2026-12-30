'use client'

import { useState, useEffect, useMemo } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogHeader, DialogTitle, useDialogFailure } from '@/components/ui/dialog'
import { DetailSection, DefRow, DefEmpty } from '@/components/ui/detail-section'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import { AttnLine } from '@/components/ui/attn-line'
import { LoadError, NotFoundState } from '@/components/ui/empty-state'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { PageHeader } from '@/components/ui/page-header'
import { PageMoreItem, PageMoreMenu } from '@/components/ui/page-more-menu'
import { RecordAction, RecordHeader } from '@/components/ui/record-header'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { TrashIcon } from '@/components/icons'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { formatAmount, formatDate } from '@/lib/utils'
import SupplierForm from '@/components/suppliers/SupplierForm'
import Link from 'next/link'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import type { Supplier, SupplierType, CreateSupplierInput } from '@/types'
import { DetailPageSkeleton } from '@/components/common/DetailPageSkeleton'
import { PartyFactsSection } from '@/components/parties/PartyFactsSection'
import { usePartyDossier } from '@/components/parties/use-party-dossier'
import { CounterpartyRoleLink } from '@/components/parties/CounterpartyRoleLink'
import { fromRegistry, addressRowsFromRegistry, listSv } from '@/lib/parties/registry-summary'
import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { PaymentStateChips } from '@/components/supplier-invoices/PaymentStateLabel'
import { companyAttestsSupplierInvoices } from '@/lib/supplier-invoices/lifecycle'
import { useAttestPolicyOn } from '@/components/supplier-invoices/use-attest-policy-on'
import { useSupplierInvoicePaymentFacts } from '@/components/supplier-invoices/use-payment-facts'
import { supplierInvoicePaymentState, supplierInvoicePaymentStateNeedsProof } from '@/lib/supplier-invoices/payment-state'
import type { SupplierInvoiceListRow } from '@/lib/supplier-invoices/supplier-invoice-list-last-read'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { useCompanySettings } from '@/components/settings/useSettings'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'

// Supplier invoices carry their own currency; "kr" is only correct for SEK.
function amountWithCurrency(amount: number, currency?: string | null): string {
  return `${formatAmount(amount)} ${!currency || currency === 'SEK' ? 'kr' : currency}`
}

interface SupplierCurrencyStats {
  currency: string
  total_outstanding: number
  total_paid: number
}

interface SupplierStats {
  invoice_count: number
  by_currency: SupplierCurrencyStats[]
}

export default function SupplierDetailPage() {
  const { canWrite } = useCanWrite()
  const params = useParams()
  const router = useRouter()
  const { toast } = useToast()
  const t = useTranslations('supplier_detail')
  const errorLocale = useLocale() as ErrorLocale
  const tSuppliers = useTranslations('suppliers')
  const tCommon = useTranslations('common')
  const tParties = useTranslations('parties')
  const tInvoices = useTranslations('supplier_invoices')
  // Without an attest step (kontantmetoden, or no attest policy on)
  // nothing waits for an attest.
  const { settings: companySettings } = useCompanySettings()
  const attestPolicyOn = useAttestPolicyOn()
  const attests = companyAttestsSupplierInvoices(companySettings?.accounting_method, attestPolicyOn)
  const [supplier, setSupplier] = useState<Supplier & { stats?: SupplierStats } | null>(null)
  const partyId = (supplier as { party_id?: string | null } | null)?.party_id ?? null
  // The codes its new invoices are tagged with, in dimension-number order.
  const defaultDimensionsLabel = Object.entries(supplier?.default_dimensions ?? {})
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([, code]) => code)
    .join(' · ')
  const party = usePartyDossier(partyId)
  const registryAddress = party.registry?.contact.address ? addressRowsFromRegistry(party.registry.contact.address) : null
  // Which contact fields carry what the register said: one note for the
  // section, not a tag under every row.
  const registryFields = [
    fromRegistry(supplier?.email, party.registry?.contact.email) ? tParties('fact_email') : null,
    fromRegistry(supplier?.phone, party.registry?.contact.phone) ? tParties('fact_phone') : null,
    !!registryAddress && fromRegistry(supplier?.address_line1, registryAddress.address_line1) && fromRegistry(supplier?.city, registryAddress.city) ? tParties('facts_address_short') : null,
    fromRegistry(supplier?.vat_number, party.registry?.vat_number) ? tParties('fact_vat') : null,
  ].filter((x): x is string => !!x)
  const registryNote = registryFields.length ? (
    <p className="pt-2 text-xs text-muted-foreground">{tParties('facts_contact_from_registry', { fields: listSv(registryFields, tParties('facts_list_and')) })}</p>
  ) : null
  // Each row carries the payment instruction that already covers it (GET /api/supplier-invoices).
  const [invoices, setInvoices] = useState<SupplierInvoiceListRow[]>([])
  // What the rows cannot say themselves about their payment, as on the list.
  const today = todayIsoStockholm()
  const paymentFacts = useSupplierInvoicePaymentFacts(
    invoices
      .filter((inv) => supplierInvoicePaymentStateNeedsProof(inv, today))
      .map((inv) => ({ id: inv.id, version: inv.updated_at })),
  )
  // Whether the invoice list is read: a failed read must never show "Inga
  // fakturor registrerade", which is only true after a real answer.
  const [invoicesState, setInvoicesState] = useState<'loading' | 'loaded' | 'failed'>('loading')
  const [isLoading, setIsLoading] = useState(true)
  // What the last read left: nothing wrong, the supplier is gone, or the read
  // failed. A failure with no supplier on screen says so in place of it; a
  // supplier already on screen stays, with one line above it.
  const [loadError, setLoadError] = useState<{ kind: 'not_found' } | { kind: 'failed'; description: string } | null>(
    null,
  )
  const [isEditOpen, setIsEditOpen] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  // A refused edit says so beside the form's save (FormSubmitRow), never in a toast.
  const [editFailure, setEditFailure] = useDialogFailure(isEditOpen)
  const { dialogProps: confirmDialogProps, confirm: confirmAction } = useDestructiveConfirm()

  const supplierTypeLabels = useMemo<Record<SupplierType, string>>(() => ({
    swedish_business: t('type_swedish'),
    eu_business: t('type_eu'),
    non_eu_business: t('type_non_eu'),
  }), [t])

  async function fetchSupplier() {
    // The skeleton is for the first load and for another supplier. A refetch
    // after a party fact reconciles behind the card on screen, as the edit
    // and the invoice page do.
    if (!supplier || supplier.id !== String(params.id)) setIsLoading(true)
    // try/finally: this runs from an effect, so a throw out of fetch/res.json()
    // (dropped connection, non-JSON error page) would be an unhandled rejection
    // and leave isLoading stuck true on a spinner that never resolves.
    try {
      const res = await fetch(`/api/suppliers/${params.id}`)
      const body = await res.json().catch(() => null)
      // `body.error` is the canonical envelope OBJECT, not a string: handing it
      // straight to the toast made the root <Toaster> render an object as a
      // React child, which throws past every segment error boundary and lands
      // the whole app on global-error. Route it through getErrorMessage, same
      // as every other call site in this file.
      if (!res.ok || body?.error) {
        setLoadError(
          res.status === 404
            ? { kind: 'not_found' }
            : { kind: 'failed', description: getErrorMessage(body, { statusCode: res.status, context: 'supplier', locale: errorLocale }) },
        )
      } else {
        setSupplier(body.data)
        setLoadError(null)
      }
    } catch (err) {
      setLoadError({ kind: 'failed', description: getErrorMessage(err, { context: 'supplier', locale: errorLocale }) })
    } finally {
      setIsLoading(false)
    }
  }

  async function fetchInvoices() {
    try {
      const res = await fetch(
        `/api/supplier-invoices?status=all&supplier_id=${encodeURIComponent(String(params.id))}`,
      )
      if (!res.ok) {
        setInvoicesState('failed')
        return
      }
      const { data } = await res.json()
      setInvoices((data ?? []) as SupplierInvoiceListRow[])
      setInvoicesState('loaded')
    } catch {
      setInvoicesState('failed')
    }
  }

  useEffect(() => {
    fetchSupplier()
    fetchInvoices()
  }, [params.id])

  async function handleUpdate(data: CreateSupplierInput) {
    setEditFailure(null)
    setIsSaving(true)
    // try/finally: a dropped connection or a non-JSON error page threw out of
    // here and left Spara spinning with nothing said.
    try {
      const res = await fetch(`/api/suppliers/${params.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
      const result = await res.json().catch(() => null)
      if (!res.ok) {
        setEditFailure(`${t('update_failed_title')}: ${getErrorMessage(result, { context: 'supplier', locale: errorLocale, statusCode: res.status })}`)
      } else {
        toast({ title: t('saved_title'), description: t('saved_description') })
        // Every supplier picker reads the cached roster: refresh it now, not
        // after the dedupe window, so a renamed supplier shows renamed.
        void invalidateReferenceData('ref:suppliers')
        setSupplier({ ...result.data, stats: supplier?.stats })
        setIsEditOpen(false)
      }
    } catch (err) {
      setEditFailure(`${t('update_failed_title')}: ${getErrorMessage(err, { context: 'supplier', locale: errorLocale })}`)
    } finally {
      setIsSaving(false)
    }
  }

  async function handleDelete() {
    // The action runs inside the confirm: a refusal stays there, said in its footer.
    await confirmAction(
      {
        title: t('delete_confirm_title'),
        description: t('delete_confirm_description', { name: supplier?.name ?? '' }),
        confirmLabel: t('delete_confirm_label'),
        variant: 'destructive',
      },
      async () => {
        const res = await fetch(`/api/suppliers/${params.id}`, { method: 'DELETE' })
        const result = await res.json()
        if (!res.ok) return `${t('delete_failed_title')}: ${getErrorMessage(result, { context: 'supplier', locale: errorLocale })}`
        toast({ title: t('deleted_title'), description: t('deleted_description') })
        void invalidateReferenceData('ref:suppliers')
        router.push('/suppliers')
      },
    )
  }

  if (isLoading) {
    return <DetailPageSkeleton layout="register" figures />
  }

  if (!supplier) {
    return (
      <div className="space-y-8">
        <PageHeader title={tSuppliers('title')} />
        {loadError?.kind === 'failed' ? (
          <LoadError
            title={t('load_failed_title')}
            description={loadError.description}
            onRetry={() => void fetchSupplier()}
          />
        ) : (
          <NotFoundState title={t('not_found')} backHref="/suppliers" backLabel={t('back')} />
        )}
      </div>
    )
  }

  // One fallback row keeps the figures band composed for a supplier that has
  // no invoices yet: zeros in the supplier's own default currency.
  const currencyRows = supplier.stats?.by_currency?.length
    ? supplier.stats.by_currency
    : [{ currency: supplier.default_currency || 'SEK', total_outstanding: 0, total_paid: 0 }]

  return (
    <div className="space-y-8 stagger-enter">
      {/* Header: serif name over a quiet type/org kicker, quiet actions right */}
      <div>
        <RecordHeader
          parent={{ label: tSuppliers('title'), href: '/suppliers' }}
          title={supplier.name}
          facts={<>
            {supplierTypeLabels[supplier.supplier_type]}
            {supplier.org_number ? ` · ${t('kicker_org', { number: formatOrgNumberDisplay(supplier.org_number) })}` : ''}
          </>}
          actions={<>
            <RecordAction canWrite={canWrite} lockedTitle={t('viewer_disabled_tooltip')} onClick={() => setIsEditOpen(true)}>{t('edit')}</RecordAction>
            {/* A supplier with invoices is kept with them: said here, not as a refusal after a confirm that promised a removal. */}
            <PageMoreMenu>
              <PageMoreItem
                canWrite={canWrite}
                blocked={supplier.stats?.invoice_count ? t('delete_has_invoices') : null}
                onSelect={handleDelete}
                destructive
                icon={<TrashIcon className="h-4 w-4" />}
              >
                {t('delete')}
              </PageMoreItem>
            </PageMoreMenu>
          </>}
        />
      </div>

      {loadError && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void fetchSupplier() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}

      {/* Figures band: the three headline numbers, flat on the page */}
      <div className="grid gap-6 sm:grid-cols-3">
        <div>
          <p className="text-xs font-medium text-muted-foreground">
            {t('outstanding')}
          </p>
          <div className="mt-1">
            {currencyRows.map((row) => (
              <p key={row.currency} className="font-display text-xl tabular-nums">
                {amountWithCurrency(row.total_outstanding, row.currency)}
              </p>
            ))}
          </div>
        </div>
        <div>
          <p className="text-xs font-medium text-muted-foreground">
            {t('total_paid')}
          </p>
          <div className="mt-1">
            {currencyRows.map((row) => (
              <p key={row.currency} className="font-display text-xl tabular-nums">
                {amountWithCurrency(row.total_paid, row.currency)}
              </p>
            ))}
          </div>
        </div>
        <div>
          <p className="text-xs font-medium text-muted-foreground">
            {t('invoice_count')}
          </p>
          <p className="mt-1 font-display text-xl tabular-nums">
            {supplier.stats?.invoice_count || 0}
          </p>
        </div>
      </div>

      {/* The invoices fill the left; the facts sit in a capped column on the
          right (V7 register detail: label-value rows do not stretch). Below
          lg the facts come first, as in the markup. */}
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-start lg:gap-x-12">
      <div className="min-w-0 space-y-8 lg:order-2">
      {partyId && party.dossier ? (
        <PartyFactsSection
          partyId={partyId}
          rowName={supplier.name}
          canWrite={canWrite}
          dossier={party.dossier}
          registry={party.registry}
          scbEnabled={party.scbEnabled}
          onChanged={async () => {
            await party.reload()
            await fetchSupplier()
          }}
        />
      ) : null}
      {partyId && party.dossier ? <CounterpartyRoleLink partyId={partyId} dossier={party.dossier} role="supplier" /> : null}

      <DetailSection kicker={t('contact_section_title')}>
        <DefRow label={t('def_email')}>
          {supplier.email ? <span className="break-all">{supplier.email}</span> : <DefEmpty />}
        </DefRow>
        <DefRow label={t('def_phone')}>
          {supplier.phone || <DefEmpty />}
        </DefRow>
        <DefRow label={t('def_address')}>
          {supplier.address_line1 || supplier.city ? (
            <div>
              {supplier.address_line1 && <p>{supplier.address_line1}</p>}
              {supplier.address_line2 && <p>{supplier.address_line2}</p>}
              {(supplier.postal_code || supplier.city) && (
                <p>{[supplier.postal_code, supplier.city].filter(Boolean).join(' ')}</p>
              )}
            </div>
          ) : (
            <DefEmpty />
          )}
        </DefRow>
        {supplier.vat_number && (
          <DefRow label={t('def_vat')}>
            {supplier.vat_number}
          </DefRow>
        )}
        {registryNote}
      </DetailSection>

      <DetailSection kicker={t('payment_section_title')}>
        {supplier.auto_debit && <DefRow label={t('def_payment_way')}>{t('payment_way_auto_debit')}</DefRow>}
        {supplier.account_number && (
          <DefRow label={t('def_bank_account')}>
            <span className="tabular-nums">
              {[supplier.clearing_number, supplier.account_number].filter(Boolean).join(', ')}
            </span>
          </DefRow>
        )}
        {supplier.bankgiro && (
          <DefRow label={t('def_bankgiro')}>
            <span className="tabular-nums">{supplier.bankgiro}</span>
          </DefRow>
        )}
        {supplier.plusgiro && (
          <DefRow label={t('def_plusgiro')}>
            <span className="tabular-nums">{supplier.plusgiro}</span>
          </DefRow>
        )}
        {supplier.iban && (
          <DefRow label={t('def_iban')}>
            <span className="tabular-nums">{supplier.iban}</span>
          </DefRow>
        )}
        {supplier.bic && (
          <DefRow label={t('def_bic')}>
            <span className="tabular-nums">{supplier.bic}</span>
          </DefRow>
        )}
        {supplier.bank_name && (
          <DefRow label={t('def_bank_name')}>{supplier.bank_name}</DefRow>
        )}
        <DefRow label={t('def_payment_terms')}>
          {t('payment_terms_value', { days: supplier.default_payment_terms })}
        </DefRow>
        <DefRow label={t('def_currency')}>{supplier.default_currency}</DefRow>
        <DefRow label={t('def_expense_account')}>
          {supplier.default_expense_account ? (
            <span className="tabular-nums">{supplier.default_expense_account}</span>
          ) : (
            <DefEmpty />
          )}
        </DefRow>
        {companySettings?.dimensions_enabled === true && (
          <DefRow label={t('def_default_dimensions')}>
            {defaultDimensionsLabel ? <span data-ph-mask="">{defaultDimensionsLabel}</span> : <DefEmpty />}
          </DefRow>
        )}
        {supplier.notes && (
          <DefRow label={t('def_notes')}>
            <span className="whitespace-pre-line" data-ph-mask="">{supplier.notes}</span>
          </DefRow>
        )}
      </DetailSection>

      </div>
      <div className="min-w-0 space-y-8 lg:order-1">
      <DetailSection
        kicker={t('invoices_section_title')}
        aside={canWrite ? (
          // The register dialog opens with this supplier chosen and its
          // defaults applied (supplier-invoices/page.tsx reads ?supplier=).
          <Link href={`/supplier-invoices?new=1&supplier=${encodeURIComponent(supplier.id)}`} className={QUIET_LINK_CLASS}>
            {t('new_invoice')}
          </Link>
        ) : undefined}
      >
          {invoicesState === 'failed' ? (
            <LoadError
              title={t('invoices_load_failed')}
              onRetry={() => {
                setInvoicesState('loading')
                void fetchInvoices()
              }}
              className="pt-4"
            />
          ) : invoicesState === 'loading' ? (
            <LateReveal className="space-y-3 py-4">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
            </LateReveal>
          ) : invoices.length === 0 ? (
            <p className="text-muted-foreground text-sm py-4">
              {t('no_invoices')}
            </p>
          ) : (
            /* One line per invoice, the customer-detail shape: the side
               column is too narrow for a seven-column table, and arrival
               number and invoice date live on the invoice itself.
               Chips mark exceptions: paid and to pay render as muted text. */
            <div className="divide-y-hairline">
              {invoices.map((inv) => {
                // Paid or not, in the words of the supplier invoice list and
                // the invoice itself (lib/supplier-invoices/payment-state.ts).
                const paymentState = supplierInvoicePaymentState(inv, { today, proof: paymentFacts[inv.id]?.proof })
                return (
                  <Link
                    key={inv.id}
                    href={`/supplier-invoices/${inv.id}`}
                    className="flex items-center gap-3 py-3 text-sm transition-colors duration-150 hover:bg-secondary/35"
                  >
                    <span className="min-w-0 truncate">
                      {inv.supplier_invoice_number ?? (
                        <span className="text-muted-foreground">{tInvoices('number_missing')}</span>
                      )}
                    </span>
                    <span className="hidden shrink-0 text-muted-foreground tabular-nums sm:inline">
                      {formatDate(inv.due_date)}
                    </span>
                    <span className="ml-auto shrink-0 tabular-nums">
                      {amountWithCurrency(inv.total, inv.currency)}
                    </span>
                    {/* A partial payment keeps its outstanding balance visible. */}
                    {Number(inv.remaining_amount) > 0 &&
                      Number(inv.remaining_amount) !== Number(inv.total) && (
                        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                          {t('remaining_inline', {
                            amount: amountWithCurrency(inv.remaining_amount, inv.currency),
                          })}
                        </span>
                      )}
                    {/* The same state as the supplier invoice list and the invoice itself. */}
                    <PaymentStateChips invoice={inv} state={paymentState} attests={attests} className="shrink-0" />
                  </Link>
                )
              })}
            </div>
          )}
      </DetailSection>
      </div>
      </div>

      <DestructiveConfirmDialog {...confirmDialogProps} />

      {/* Edit Dialog */}
      <Dialog open={isEditOpen} onOpenChange={setIsEditOpen}>
        <DialogContent size="wide">
          <DialogHeader>
            <DialogTitle>{t('edit_dialog_title')}</DialogTitle>
          </DialogHeader>
          <SupplierForm
            onSubmit={handleUpdate}
            failure={editFailure}
            isLoading={isSaving}
            initialData={{
              name: supplier.name,
              supplier_type: supplier.supplier_type,
              email: supplier.email || '',
              phone: supplier.phone || '',
              address_line1: supplier.address_line1 || '',
              address_line2: supplier.address_line2 || '',
              postal_code: supplier.postal_code || '',
              city: supplier.city || '',
              country: supplier.country || 'SE',
              org_number: supplier.org_number || '',
              vat_number: supplier.vat_number || '',
              bankgiro: supplier.bankgiro || '',
              plusgiro: supplier.plusgiro || '',
              iban: supplier.iban || '',
              bic: supplier.bic || '',
              bank_name: supplier.bank_name || '',
              // Every field the form submits starts from the stored value: one
              // left out here was written back as empty on the next save
              // (clearing and account number, the self-billing agreement and
              // autogiro were reset that way).
              clearing_number: supplier.clearing_number || '',
              account_number: supplier.account_number || '',
              default_expense_account: supplier.default_expense_account || '',
              default_payment_terms: supplier.default_payment_terms,
              default_currency: supplier.default_currency || 'SEK',
              self_billing_agreement_ref: supplier.self_billing_agreement_ref || '',
              auto_debit: supplier.auto_debit ?? false,
              default_dimensions: supplier.default_dimensions ?? {},
              notes: supplier.notes || '',
            }}
          />
        </DialogContent>
      </Dialog>
    </div>
  )
}
