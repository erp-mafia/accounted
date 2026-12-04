import { getBranding } from '@/lib/branding/service'
import { attestMailHtml, attestMailParagraph } from './attest-mail-layout'

/** The template's name, as the send log speaks of it. */
export const BYRA_PAY_REQUEST_TEMPLATE = 'byra_pay_request'

export interface ByraPayRequestEmailData {
  /** The client company asked to pay. */
  companyName: string
  /** The byrå's name. */
  byraName: string
  /** The person at the byrå who asked. */
  requester: string
  /** While the byrå's test runs: the long date it ends. */
  testEndLabel: string | null
  /**
   * While the byrå's test runs: the earliest the company's first charge falls
   * when it starts before the end (lib/byra-billing/defer.ts): the end itself,
   * or Stripe's earliest allowed moment after it in the test's last two days.
   */
  firstChargeLabel: string | null
  /** The company's Abonnemang (Inställningar > Abonnemang), where the plan is started. */
  billingUrl: string
  /** A second ask for the same company. */
  reminder: boolean
  /** Brand override (WL-13): the app name of the company's brand. Absent = platform default. */
  appName?: string
}

export function generateByraPayRequestEmailSubject(data: ByraPayRequestEmailData): string {
  return data.reminder
    ? `Påminnelse: starta abonnemanget för ${data.companyName}`
    : `Starta abonnemanget för ${data.companyName}`
}

/** The sentences of the mail, shared by the HTML and the text version. */
function paragraphs(data: ByraPayRequestEmailData, appName: string): string[] {
  return [
    `${data.requester} på ${data.byraName} ber ${data.companyName} att betala sitt eget abonnemang i ${appName}.`,
    data.testEndLabel
      ? `Byråns testperiod slutar ${data.testEndLabel}. Starta abonnemanget före dess så behåller bolaget bankkopplingen, Skatteverket och e-postutskicken.${data.firstChargeLabel ? ` Startar ni före dess sker den första dragningen tidigast ${data.firstChargeLabel}.` : ''}`
      : 'Utan abonnemang ligger bolaget på gratisplanen: bankkopplingen, Skatteverket och e-postutskicken är pausade. Allt annat finns kvar.',
    `Välj ${data.companyName} och starta abonnemanget under Inställningar > Abonnemang. Ingen bindningstid.`,
  ]
}

/**
 * Who asks, what the company gets, and where to start it, with the link's
 * URL in clear text beside the button, in the one look of the mails that
 * carry a single action (attest-mail-layout.ts). The recipient is a Swedish
 * company owner, so the mail is Swedish only, like the other mails a byrå
 * sends its clients.
 */
export function generateByraPayRequestEmailHtml(data: ByraPayRequestEmailData): string {
  const appName = data.appName ?? getBranding().appName
  return attestMailHtml({
    title: `Starta abonnemanget för ${data.companyName}`,
    bodyHtml: paragraphs(data, appName).map(attestMailParagraph).join('\n      '),
    button: { label: 'Starta abonnemanget', url: data.billingUrl },
    showUrl: true,
    footer: 'Om du inte väntade dig det här mejlet kan du bortse från det.',
    appName: data.appName,
  })
}

export function generateByraPayRequestEmailText(data: ByraPayRequestEmailData): string {
  const appName = data.appName ?? getBranding().appName
  return [
    ...paragraphs(data, appName).flatMap((text) => [text, '']),
    `Starta abonnemanget: ${data.billingUrl}`,
    '',
    'Om du inte väntade dig det här mejlet kan du bortse från det.',
  ].join('\n')
}
