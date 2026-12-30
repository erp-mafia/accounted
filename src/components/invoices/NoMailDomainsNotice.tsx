'use client'

import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { useDomainsWithoutMail } from '@/components/invoices/use-no-mail-domains'
import { useCompany } from '@/contexts/CompanyContext'
import { emailDomainsOf, recipientsShownTo, type ResolvedInvoiceEmailRecipients } from '@/lib/invoices/email-recipients'

/**
 * The domains among a send's recipients that take no mail (useDomainsWithoutMail):
 * a mistyped one is said before the send, never refused. The send steps of an
 * invoice, a credit note, an order confirmation, a payment confirmation and a
 * reminder draw this line; a send of several draws NoMailInvoicesNotice. A
 * blind copy is named only to those who see them.
 */
export function NoMailDomainsNotice({
  recipients,
  domains,
  byHand = false,
  customerId,
  onOpenCustomer,
}: {
  /** Who the email goes to, or `domains` where the server has already read it (mailDomainsShownTo). */
  recipients?: ResolvedInvoiceEmailRecipients
  domains?: readonly string[]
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
  const asked = domains ?? (recipients ? emailDomainsOf(byHand ? recipients.to : recipientsShownTo(role, recipients)) : [])
  const noMail = [...useDomainsWithoutMail(asked)]
  if (noMail.length === 0) return null
  const openCustomer = onOpenCustomer ? { onClick: onOpenCustomer } : customerId ? { href: `/customers/${customerId}` } : null
  return (
    <AttnLine action={openCustomer ? { label: t('recipient_domain_open_customer'), ...openCustomer } : undefined}>
      {/* data-ph-mask: the domain is the customer's. */}
      <span data-ph-mask="">
        {noMail.length === 1
          ? t('recipient_domain_no_mail', { domain: noMail[0] })
          : t('recipient_domains_no_mail', { domains: noMail.join(', ') })}
      </span>
    </AttnLine>
  )
}
