import type { Locale } from '@/i18n/config'
import { LEGAL_PROVIDER } from '@/lib/legal/documents'
import { formatDateLong } from '@/lib/utils'
import { attestMailHtml, attestMailParagraph, escapeHtml } from './attest-mail-layout'

export interface OmbudLinkEmailData {
  locale: Locale
  /** Who asks: the byrå when the sender acts through one, else the person, else the company. */
  requester: string
  /** The sender's confirmed login address. */
  requesterEmail: string
  companyName: string
  /** The company's org number; null for a sole trader, whose number is their own. */
  orgNumber: string | null
  appName: string
  /** The link to Skatteverket; null in the preview, which is shown before the link is made. */
  url: string | null
  /** The last day the link opens (yyyy-mm-dd). */
  lastDay: string
}

/** The two behörigheter, by the names Skatteverket shows the person who signs. */
const BEHORIGHETER = ['Skattekonto, bara läsbehörighet', 'Momsdeklaration, ombud'] as const

/**
 * The mail's own words. `from` comes before the requester's name and `asks`
 * after it, so that a name never opens the mail. The subject holds no name
 * a sender has written.
 */
function words({ locale, requesterEmail, companyName, orgNumber, appName, lastDay }: OmbudLinkEmailData) {
  const company = orgNumber ? `${companyName} (${orgNumber})` : companyName
  const until = formatDateLong(lastDay, locale)
  const [skattekonto, moms] = BEHORIGHETER
  // As Skatteverket knows the ombud, whatever brand the app goes by here.
  const ombud = `${LEGAL_PROVIDER.name} (${LEGAL_PROVIDER.orgNumber})`
  if (locale === 'en') {
    return {
      subject: `Appoint ${appName} as ombud at Skatteverket`,
      from: 'This mail is sent for',
      asks: `(${requesterEmail}), who asks you to appoint ${appName} as ombud (agent) for ${company} at Skatteverket, the Swedish Tax Agency. The ombud is ${ombud}, which runs the service.`,
      access: `${appName} then fetches information about the company's tax account and VAT from Skatteverket. The person asking, and others with access to the company in ${appName}, can then see it.`,
      signs: `The link opens Skatteverket's e-service with everything filled in. You sign there with BankID as the company's authorised signatory (the owner of a sole trader business, an enskild firma). You do not need an account in ${appName}.`,
      permissions: `The permissions are called "${skattekonto}" and "${moms}". You can withdraw them at any time in the e-service Ombud och behörigheter.`,
      button: 'Open at Skatteverket',
      footer: `The link is valid until ${until}. Do not sign if the company is wrong, if you do not know the person asking or if you did not expect this.`,
    }
  }
  return {
    subject: `Utse ${appName} som ombud hos Skatteverket`,
    from: 'Det här mejlet skickas åt',
    asks: `(${requesterEmail}), som ber dig utse ${appName} som ombud för ${company} hos Skatteverket. Ombudet är ${ombud}, som driver tjänsten.`,
    access: `${appName} hämtar då uppgifter om företagets skattekonto och moms från Skatteverket. Den som frågar, och andra med tillgång till företaget i ${appName}, kan då se uppgifterna.`,
    signs: `Länken öppnar Skatteverkets e-tjänst med allt ifyllt. Du signerar där med BankID, som firmatecknare (i enskild firma som ägare). Du behöver inget konto i ${appName}.`,
    permissions: `Behörigheterna heter ”${skattekonto}” och ”${moms}”. Du kan återkalla dem när du vill i e-tjänsten Ombud och behörigheter.`,
    button: 'Öppna hos Skatteverket',
    footer: `Länken gäller till ${until}. Signera inte om företaget är fel, om du inte känner den som frågar eller om du inte väntade dig det här.`,
  }
}

/**
 * The mail with the link that appoints the app as a company's ombud at
 * Skatteverket, to the person who may sign for the company. They may never
 * have heard of the app, and what they sign gives it access to a company's
 * tax account: so the mail says who asks with an address that is proven
 * theirs and who will see the company's figures, names the company by its org
 * number and what is signed as Skatteverket's page does, shows where the link
 * goes, and tells whoever does not know the sender not to sign.
 */
export function ombudLinkEmail(data: OmbudLinkEmailData): { subject: string; html: string; text: string } {
  const { subject, from, asks, access, signs, permissions, button, footer } = words(data)
  return {
    subject,
    html: attestMailHtml({
      title: subject,
      bodyHtml:
        `<p style="margin: 0 0 16px 0; font-size: 15px;">${escapeHtml(from)} <strong>${escapeHtml(data.requester)}</strong> ${escapeHtml(asks)}</p>` +
        attestMailParagraph(access) +
        attestMailParagraph(signs) +
        attestMailParagraph(permissions),
      button: { label: button, url: data.url },
      showUrl: true,
      footer,
      appName: data.appName,
      locale: data.locale,
    }),
    text: [`${from} ${data.requester} ${asks}`, access, signs, permissions, ...(data.url ? [`${button}: ${data.url}`] : []), footer].join('\n\n'),
  }
}
