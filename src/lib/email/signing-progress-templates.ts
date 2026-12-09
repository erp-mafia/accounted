import { getBranding } from '@/lib/branding/service'
import { formatSigningShortMoment } from '@/lib/signing/format'
import type { MailLogo } from '@/lib/signing/logo'
import {
  SIGNING_MAIL_COLORS as C,
  SIGNING_MAIL_SANS,
  buttonBlock,
  documentCard,
  escapeHtml,
  escapeMultiline,
  formatSigningDeadline,
  headingBlock,
  logoBlock,
  oneLine,
  paragraph,
  signingMailPage,
} from '@/lib/email/signing-mail-layout'

/** The templates' names, as the send log speaks of them. */
export const SIGNING_SIGNER_SIGNED_TEMPLATE = 'signing_signer_signed'
export const SIGNING_SIGNER_DECLINED_TEMPLATE = 'signing_signer_declined'

export interface SigningProgressSigner {
  name: string
  role: string | null
  status: 'pending' | 'signed' | 'declined'
  /** ISO instant they signed, when they have. */
  signedAt: string | null
}

export interface SigningProgressEmailData {
  /** The company the document is signed for. */
  companyName: string
  /** The document's title as the sender named it. */
  title: string
  /** Who signed or declined, as the sender named them. */
  signerName: string
  /** Everyone asked to sign, in order. */
  signers: SigningProgressSigner[]
  /** ISO instant the links run out. */
  expiresAt: string
  /** The decline's reason, when the signer gave one. */
  reason?: string | null
  /** Where the sender follows the request: the app's Signeringar page. */
  requestsUrl: string
  /** The company logo; absent draws the company's initials. */
  logo?: MailLogo | null
  /** The platform the mail went out through: the brand's app name, else ours. Absent = platform default. */
  platformName?: string
}

const STATUS_WORD = { pending: 'Väntar', signed: 'Signerat', declined: 'Avböjde' } as const

/** "Anna" / "Anna och Bo" / "Anna, Bo och Cecilia". */
function nameList(names: string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} och ${names[names.length - 1]}`
}

function signedCount(data: SigningProgressEmailData): string {
  const signed = data.signers.filter((s) => s.status === 'signed').length
  return `${signed} av ${data.signers.length} har signerat`
}

function pendingNames(data: SigningProgressEmailData): string[] {
  return data.signers.filter((s) => s.status === 'pending').map((s) => s.name)
}

/** Where one signer stands; on a closed request nobody is waiting any more, so a signer who had not signed reads "Inte signerat". */
function statusWord(s: SigningProgressSigner, closed: boolean): string {
  if (s.status === 'signed' && s.signedAt) return formatSigningShortMoment(s.signedAt)
  if (closed && s.status === 'pending') return 'Inte signerat'
  return STATUS_WORD[s.status]
}

function statusRows(signers: SigningProgressSigner[], closed: boolean): string {
  return signers
    .map((s) => {
      const when = statusWord(s, closed)
      return `
          <tr>
            <td colspan="2" style="padding: 0 16px; font-family: ${SIGNING_MAIL_SANS};">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-top: 1px solid ${C.hairline};">
                <tr>
                  <td valign="top" style="padding: 12px 12px 12px 0; font-size: 14px; line-height: 1.4; color: ${C.ink};">${escapeHtml(s.name)}<br><span style="font-size: 13px; color: ${C.muted};">${escapeHtml(s.role || 'Undertecknare')}</span></td>
                  <td valign="top" align="right" style="padding: 12px 0; font-size: 13px; line-height: 1.4; color: ${C.muted}; white-space: nowrap;">${escapeHtml(when)}</td>
                </tr>
              </table>
            </td>
          </tr>`
    })
    .join('')
}

function footer(data: SigningProgressEmailData): string {
  return `Skickat för ${data.companyName.trim()} med ${data.platformName ?? getBranding().appName}. Du får mejlet för att du skickade dokumentet för signering.`
}

// -----------------------------------------------------------------------------
// One signer signed, others still to sign
// -----------------------------------------------------------------------------

export function generateSignerSignedEmailSubject(data: SigningProgressEmailData): string {
  return oneLine(`${data.signerName} har signerat: ${data.title}`)
}

function waitingLine(data: SigningProgressEmailData): string {
  const waiting = pendingNames(data)
  return waiting.length > 0
    ? `Väntar på ${nameList(waiting)}. Länkarna gäller till ${formatSigningDeadline(data.expiresAt)}.`
    : 'Alla har signerat.'
}

/**
 * To the person who sent the document: one of the signers has signed and
 * others have not yet. The last signature sends the signed copy instead
 * (signing-completed-templates.ts), so this mail never says "klart".
 */
export function generateSignerSignedEmailHtml(data: SigningProgressEmailData): string {
  return signingMailPage({
    title: escapeHtml(generateSignerSignedEmailSubject(data)),
    preheader: escapeHtml(`${signedCount(data)}. ${waitingLine(data)}`),
    blocks: [
      logoBlock(data.companyName, data.logo),
      headingBlock(`${escapeHtml(data.signerName)} har signerat`),
      documentCard(data.title, [signedCount(data)], statusRows(data.signers, false)),
      paragraph(escapeHtml(waitingLine(data))),
      buttonBlock('Visa signeringen', data.requestsUrl),
    ],
    footer: escapeHtml(footer(data)),
  })
}

export function generateSignerSignedEmailText(data: SigningProgressEmailData): string {
  return [
    `${data.signerName} har signerat.`,
    '',
    data.title,
    signedCount(data),
    '',
    ...data.signers.map((s) => `- ${s.name}${s.role ? `, ${s.role}` : ''}: ${statusWord(s, false)}`),
    '',
    waitingLine(data),
    '',
    `Visa signeringen: ${data.requestsUrl}`,
    '',
    footer(data),
  ].join('\n')
}

// -----------------------------------------------------------------------------
// A signer declined: the request is closed for everyone
// -----------------------------------------------------------------------------

export function generateSignerDeclinedEmailSubject(data: SigningProgressEmailData): string {
  return oneLine(`${data.signerName} avböjde att signera: ${data.title}`)
}

const DECLINED_NEXT = 'Signeringen är stängd för alla, så ingen kan signera längre. Ska dokumentet ändå signeras skickar du det på nytt.'

/** To the person who sent the document: a signer declined, with their reason when they gave one. */
export function generateSignerDeclinedEmailHtml(data: SigningProgressEmailData): string {
  const reason = data.reason?.trim()
  return signingMailPage({
    title: escapeHtml(generateSignerDeclinedEmailSubject(data)),
    preheader: escapeHtml(reason ? `"${reason}"` : DECLINED_NEXT),
    blocks: [
      logoBlock(data.companyName, data.logo),
      headingBlock(`${escapeHtml(data.signerName)} avböjde att signera`),
      documentCard(data.title, [signedCount(data)], statusRows(data.signers, true)),
      ...(reason ? [paragraph(`${escapeHtml(data.signerName)} skrev: &rdquo;${escapeMultiline(reason)}&rdquo;`)] : []),
      paragraph(escapeHtml(DECLINED_NEXT)),
      buttonBlock('Visa signeringen', data.requestsUrl),
    ],
    footer: escapeHtml(footer(data)),
  })
}

export function generateSignerDeclinedEmailText(data: SigningProgressEmailData): string {
  const reason = data.reason?.trim()
  return [
    `${data.signerName} avböjde att signera.`,
    '',
    data.title,
    signedCount(data),
    '',
    ...data.signers.map((s) => `- ${s.name}${s.role ? `, ${s.role}` : ''}: ${statusWord(s, true)}`),
    ...(reason ? ['', `${data.signerName} skrev: ”${reason}”`] : []),
    '',
    DECLINED_NEXT,
    '',
    `Visa signeringen: ${data.requestsUrl}`,
    '',
    footer(data),
  ].join('\n')
}
