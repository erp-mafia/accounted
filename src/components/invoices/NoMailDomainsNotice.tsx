'use client'

import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { useNoMailDomains } from '@/components/invoices/use-no-mail-domains'
import { useCompany } from '@/contexts/CompanyContext'
import type { ResolvedInvoiceEmailRecipients } from '@/lib/invoices/email-recipients'

/**
 * The domains among a send's recipients that take no mail (useNoMailDomains):
 * a mistyped one is said before the send, never refused. The send steps of an
 * invoice, a credit note and an order confirmation draw this line. A blind copy
 * is named only to those who see them.
 */
export function NoMailDomainsNotice({
  recipients,
  byHand = false,
  customerId,
  onOpenCustomer,
}: {
  recipients: ResolvedInvoiceEmailRecipients
  /** Sent outside the app: the customer's address is the one the person will have used. */
  byHand?: boolean
  customerId?: string
  /**
   * Opens the customer's card in place of its page, where leaving would lose the document. Left out while
   * the document is sent: the confirm stays until the answer is in.
   */
  onOpenCustomer?: () => void
}) {
  const t = useTranslations('invoice_send_dialog')
  const { role } = useCompany()
  const { to, cc, bcc } = recipients
  const domains = useNoMailDomains(byHand ? to : [...to, ...cc, ...(role === 'owner' || role === 'admin' ? bcc : [])])
  if (domains.length === 0) return null
  const openCustomer = onOpenCustomer ? { onClick: onOpenCustomer } : customerId ? { href: `/customers/${customerId}` } : null
  return (
    <AttnLine action={openCustomer ? { label: t('recipient_domain_open_customer'), ...openCustomer } : undefined}>
      {/* data-ph-mask: the domain is the customer's. */}
      <span data-ph-mask="">
        {domains.length === 1
          ? t('recipient_domain_no_mail', { domain: domains[0] })
          : t('recipient_domains_no_mail', { domains: domains.join(', ') })}
      </span>
    </AttnLine>
  )
}
