/**
 * Outbound bot copy for the WhatsApp channel (approved conversation spec
 * M1-M18; M5-M10 are the PR4 conversation layer).
 *
 * Server-side constants, NOT messages/*.json: these strings are sent from
 * webhook/worker contexts where no next-intl session exists (same pattern as
 * lib/email/reminder-templates.ts). Domain terms (Underlag, verifikation) stay
 * Swedish in both locales per the i18n rules. WhatsApp formatting subset only
 * (*bold*, _italic_); never em/en dashes, per repo hard rule.
 *
 * Locale: the chat has no session, and no per-user locale is stored server-side
 * today, so dispatch always sends 'sv'. The 'en' variants exist so the wiring
 * is a one-line change once a stored locale exists.
 */

import type { UnderlagPlace } from '@/lib/inkorg/underlag-place'

export type BotLocale = 'sv' | 'en'

/**
 * A file the company already had: when the earlier copy came in (a date
 * already worded for the chat, null when unknown) and where it is now, the
 * place every door reads (lib/inkorg/underlag-place.ts).
 */
export interface DuplicateCopyArgs {
  date: string | null
  place: UnderlagPlace
}

export interface LinkedTemplateArgs {
  companyName?: string | null
  companyCount?: number
  merchant?: string | null
  amount?: string | null
  date?: string | null
  minutes?: number
  /** The welcome names the words for the question list (lib/list-question.ts): it can reach the person. */
  questionList?: boolean
}

/** Stable ids stamped into whatsapp_messages.raw_payload.template on every send
 *  (throttle checks and tests key on these, never on the copy). */
export const TEMPLATE = {
  m1Unlinked: 'm1_unlinked',
  m2BadCode: 'm2_bad_code',
  m3Linked: 'm3_linked',
  m4Ack: 'm4_ack',
  m4AckEmpty: 'm4_ack_empty',
  m4AckUnread: 'm4_ack_unread',
  m4Duplicate: 'm4_duplicate',
  m5BurstAck: 'm5_burst_ack',
  m6CompanyQuestion: 'm6_company_question',
  m6CompanyConfirm: 'm6_company_confirm',
  m6CompanyRetry: 'm6_company_retry',
  m6BytPin: 'm6_byt_pin',
  m7Representation: 'm7_representation',
  m8RepConfirmed: 'm8_rep_confirmed',
  m8RepNeedPurpose: 'm8_rep_need_purpose',
  m8RepPartial: 'm8_rep_partial',
  m8RepDenied: 'm8_rep_denied',
  m9Resend: 'm9_resend',
  m9NoteSaved: 'm9_note_saved',
  m10Context: 'm10_context',
  m10ContextConfirm: 'm10_context_confirm',
  m11Stop: 'm11_stop',
  m12Start: 'm12_start',
  m13Help: 'm13_help',
  m14Voice: 'm14_voice',
  m15Unsupported: 'm15_unsupported',
  m16Fallback: 'm16_fallback',
  m17RateLimited: 'm17_rate_limited',
  m17RateLimitedDay: 'm17_rate_limited_day',
  m18Error: 'm18_error',
  m19NoCompany: 'm19_no_company',
  m19NoCompanyLink: 'm19_no_company_link',
  m20ReceiptsExpired: 'm20_receipts_expired',
  m21CodeRetry: 'm21_code_retry',
  m22LookupRetry: 'm22_lookup_retry',
  m23ListQuestion: 'm23_list_question',
  m24ListAnswered: 'm24_list_answered',
  m24ListClosed: 'm24_list_closed',
  m25ListEnded: 'm25_list_ended',
  m26ListAnswerTooLong: 'm26_list_answer_too_long',
  m27ListLater: 'm27_list_later',
  m28ListQuestionBack: 'm28_list_question_back',
  m29FileTooLarge: 'm29_file_too_large',
  m30ListSettled: 'm30_list_settled',
  m31ListPrepared: 'm31_list_prepared',
  m32QuestionsOff: 'm32_questions_off',
  m33QuestionsOn: 'm33_questions_on',
  m34AlbumMissing: 'm34_album_missing',
} as const

export type TemplateId = (typeof TEMPLATE)[keyof typeof TEMPLATE]

export interface ListQuestionCopyArgs {
  question: string
  why?: string | null
  /** The company's name: shown first, in bold, on a line of its own. */
  company?: string | null
  /** False leaves the closing line out. */
  closing?: boolean
}

/**
 * A list question's message: the company's name in bold when one is given,
 * the question as it was filed, why it is asked on a line of its own, then
 * the closing line.
 */
function listQuestionMessage({ question, why, company, closing = true }: ListQuestionCopyArgs, closingLine: string): string {
  const name = (company ?? '').replace(/[*\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  const lines = [...(name ? [`*${name}*`] : []), question, ...(why ? [why] : [])]
  return closing ? `${lines.join('\n')}\n\n${closingLine}` : lines.join('\n')
}

const SV = {
  m1Unlinked: () =>
    'Hej! Det här är *Accounteds dokumentmottagning*, en automatisk AI-tjänst.\n\n' +
    'För att koppla ditt nummer: öppna Accounted, gå till *Inställningar → Kopplingar → WhatsApp* och skicka den 6-siffriga koden här.\n\n' +
    'Skriv *hjälp* för att nå en människa.',

  m2BadCode: () =>
    'Koden stämmer inte eller har gått ut. Hämta en ny under *Inställningar → Kopplingar → WhatsApp* i Accounted och skicka den här inom 10 minuter.',

  m3Linked: ({ companyName, companyCount = 1, questionList = false }: LinkedTemplateArgs) => {
    const intro = companyName
      ? `Klart! Ditt nummer är kopplat till *${companyName}*.`
      : 'Klart! Ditt nummer är kopplat till *Accounted*.'
    const tips =
      'Skicka kvitton, fakturor, avtal och annan post hit som foto eller PDF så lägger jag dem rätt i Accounted: kvitton och fakturor i *Inkommande*, resten i *Arkiv*. ' +
      'Två tips: skicka som _dokument_ (gem-ikonen) för bästa skärpa, och en fil per dokument. Flersidiga dokument skickas som PDF.'
    // The words for the question list only where it can reach the person.
    const outro = questionList
      ? 'Jag är en AI-assistent. Skriv *hjälp* för mänsklig support, *stopp* för att koppla från och *inga frågor* för att slippa frågor om bokföringen.'
      : 'Jag är en AI-assistent. Skriv *hjälp* för mänsklig support, *stopp* för att koppla från.'
    // Two real ways to route a receipt, and the old copy named only one,
    // which read as if the per-receipt path did not exist. Own paragraph:
    // run together with the outro it read as a single sentence.
    const multi =
      companyCount > 1
        ? `Du är med i ${companyCount} företag i Accounted. Välj antingen ett standardföretag i panelen, ` +
          'eller skicka ett kvitto i taget så frågar jag vilket företag det gäller direkt efter varje kvitto.\n\n'
        : ''
    return `${intro}\n\n${tips}\n\n${multi}${outro}`
  },

  m4Ack: ({ merchant, amount, date }: LinkedTemplateArgs) => {
    const who = merchant ? `${merchant}, ` : ''
    const when = date ? ` (${date})` : ''
    return `*Kvitto mottaget:* ${who}${amount}${when}. Ligger i Inkommande, granska och bokför i appen.`
  },

  m4AckEmpty: () =>
    '*Mottaget.* Inget belopp att läsa av, så jag läser dokumentet och lägger det där det hör hemma: kvitton i Inkommande, annat i Arkiv.',

  // The reading was skipped: nothing will fill the fields in, so say so
  // instead of promising a reading or asking for the file again (crm#1779).
  m4AckUnread: () =>
    '*Mottaget.* Det ligger i Inkommande men lästes inte av automatiskt, så fyll i belopp och datum i appen när du bokför det.',

  // One short line: when the earlier copy came in and where it is now, the
  // upload's answer in the chat's words: the same two places every other
  // message of the chat names (Inkommande, Arkiv).
  m4Duplicate: ({ date, place }: DuplicateCopyArgs) => {
    const where =
      place.kind === 'voucher' && place.voucher
        ? `är bokförd på ${place.voucher}`
        : place.kind === 'supplier_invoice'
          ? 'är registrerad som leverantörsfaktura'
          : place.kind === 'voucher' || place.kind === 'booked'
            ? 'är bokförd'
            : place.kind === 'document'
              ? 'ligger i Arkiv'
              : 'ligger i Inkommande'
    return date ? `Den finns redan: den kom in ${date} och ${where}.` : `Den finns redan och ${where}.`
  },

  m5BurstAck: ({ lines }: { lines: string[] }) =>
    `Fick *${lines.length}* kvitton:\n` +
    lines.map((line, i) => `${i + 1}. ${line}`).join('\n') +
    '\nAlla ligger i Inkommande i Accounted.',

  // The receipt is not ingested yet when this is asked (the item is created
  // only after the company answer), so merchant/amount are unknown here.
  m6CompanyQuestion: ({ count = 1 }: { count?: number }): string =>
    count > 1 ? 'Vilket företag gäller kvittona?' : 'Vilket företag gäller kvittot?',

  m6CompanyQuestionNumbered: ({ count = 1, options }: { count?: number; options: string[] }) =>
    (count > 1 ? 'Vilket företag gäller kvittona?' : 'Vilket företag gäller kvittot?') +
    '\n\n' +
    options.map((name, i) => `${i + 1}. ${name}`).join('\n') +
    '\n\nSvara med en siffra.',

  m6CompanyConfirm: ({ companyName }: { companyName: string }) =>
    `*${companyName}*, noterat. Jag minns valet i 8 timmar (skriv *byt* för att ändra).`,

  // Typo or a typed company name while the question is open: repeat the list
  // instead of the M16 lecture or silence.
  m6CompanyRetry: ({ options }: { options: string[] }) =>
    `Jag känner inte igen svaret. Svara med en siffra 1-${options.length}:\n\n` +
    options.map((name, i) => `${i + 1}. ${name}`).join('\n'),

  m6BytPin: () => 'Okej, jag frågar vilket företag nästa gång du skickar ett kvitto.',

  m7Representation: ({ ref }: { ref?: string | null } = {}) =>
    `${ref ?? 'Det ser ut som representation.'} För att avdraget ska hålla behöver verifikationen *vilka som deltog* (namn + företag) och *syftet*.\n\n` +
    'Svara i ett meddelande, t.ex: _Lunch med Anna Berg (Volvo) och mig, uppföljning av avtal_. Svara *nej* om det inte är representation.',

  m8RepConfirmed: ({ participants, purpose }: { participants: string; purpose?: string | null }) =>
    `Tack! Noterat: ${participants}${purpose ? ` · Syfte: ${purpose}` : ''}. Följer med när kvittot bokförs.`,

  // Participants captured, purpose missing. Skatteverket wants both, so ask
  // once for the missing half only, never for the names again.
  m8RepNeedPurpose: ({ participants }: { participants: string }) =>
    `Tack! Noterat: ${participants}. En sak till: vad var syftet med mötet? Skriv en kort rad, t.ex. _uppföljning av avtal_.`,

  m8RepPartial: () =>
    'Tack! Jag har sparat ditt svar som anteckning på kvittot. Kolla att deltagare och syfte kom med när du bokför i appen.',

  m8RepDenied: () => 'Okej, ingen representation. Kvittot ligger i Inkommande som vanligt.',

  m9Resend: ({ ordinal }: { ordinal?: number | null } = {}) =>
    ordinal != null
      ? `Kvitto ${ordinal} blev för lågupplöst för att läsas av, WhatsApp komprimerar foton hårt. Skicka gärna det igen som *dokument* (gem-ikonen -> _Dokument_) så behålls full skärpa.`
      : 'Bilden blev för lågupplöst för att läsas av, WhatsApp komprimerar foton hårt.\n\n' +
        'Skicka gärna samma kvitto igen som *dokument*: gem-ikonen -> _Dokument_ -> välj bilden. Då behålls full skärpa. Kvittot ligger kvar i Inkommande så länge.',

  // Text arrived while a re-send question is open: the words cannot replace
  // the file, so they are kept as a note and the question stays open.
  m9NoteSaved: () =>
    'Tack! Sparat som anteckning på kvittot. Skicka gärna samma kvitto igen som *dokument* (gem-ikonen -> _Dokument_) så kan jag läsa av beloppen.',

  m10Context: ({ ordinal }: { ordinal?: number | null } = {}) =>
    ordinal != null
      ? `Kvitto ${ordinal}: jag kunde inte läsa av allt. Vad gäller köpet? Skriv en kort rad (t.ex. _taxi till kundmöte, 240 kr_) så sparar jag det på kvittot.`
      : '*Fil mottagen*, men jag kunde inte läsa av allt. Vad gäller köpet? Skriv en kort rad (t.ex. _taxi till kundmöte, 240 kr_) så sparar jag det på kvittot.',

  m10ContextConfirm: () => 'Tack! Sparat som anteckning på kvittot.',

  // Honest wording: `stopp` PAUSES the channel (muted_at), it does not revoke
  // the binding. Actually disconnecting is the settings panel's "Koppla från",
  // and the panel shows the paused state as "Pausad": the copy must match.
  m11Stop: () =>
    'Okej, jag pausar och slutar svara här. Numret är kvar kopplat men jag tar inte emot något mer. Dina underlag i Accounted påverkas inte.\n\n' +
    'Skicka *start* när du vill aktivera igen, eller koppla från numret helt under *Inställningar → Kopplingar → WhatsApp* i Accounted.',

  m12Start: () => 'Välkommen tillbaka! Ditt nummer är aktivt igen, skicka kvitton när du vill.',

  m13Help: () =>
    'Du når en människa på *support@accounted.se*, vi svarar vardagar, oftast samma dag. Skriv gärna vilket företag det gäller.\n\n' +
    'Här i chatten tar jag annars emot kvitton och underlag (foto eller PDF).',

  m14Voice: () =>
    'Jag kan inte lyssna på röstmeddelanden ännu. Skicka kvittot som foto eller PDF, eller skriv en kort rad text.',

  m15Unsupported: () =>
    'Jag kan ta emot bilder, PDF och Office-dokument (bild max 5 MB), inte ljud eller video. Skicka dokumentet som foto eller PDF.',

  m16Fallback: () =>
    'Jag är en automatisk dokumentmottagning och kan inte svara på frågor här i chatten. Skicka ett kvitto, en faktura eller ett avtal (foto/PDF) så tar jag hand om det, eller skriv *hjälp* för mänsklig support.',

  m17RateLimited: ({ minutes = 10 }: LinkedTemplateArgs) =>
    `Det blev många filer på kort tid, jag pausar mottagningen en stund. Försök igen om cirka ${minutes} minuter.`,

  // The 500/day company quota resets at midnight, so "cirka 10 minuter" is
  // simply wrong there: never promise a minute count we cannot keep.
  m17RateLimitedDay: () =>
    'Dagens gräns för mottagna filer är nådd för det här företaget. Jag tar emot fler i morgon, eller ladda upp direkt i appen under *Inkommande* så kommer de in nu.',

  m18Error: () =>
    'Något gick fel när jag tog emot filen. Försök igen om en stund, eller ladda upp kvittot direkt i appen under *Inkommande*. Skriv *hjälp* om det fortsätter.',

  // The company question could not even be asked: the linked user has fewer
  // than 2 companies to choose between, so the receipt cannot be filed and
  // nothing changes until they act in the app. Honest and actionable beats
  // the old silent parking.
  m19NoCompany: () =>
    'Jag kunde inte koppla kvittot till något företag. Öppna Accounted och kontrollera WhatsApp-kopplingen under *Inställningar → Kopplingar → WhatsApp*, och skicka sedan kvittot igen.',

  // A company link (a customer with no login) that files nowhere: the member
  // who made it no longer keeps the books there, or the company is archived.
  m19NoCompanyLink: () =>
    'Jag kunde inte ta emot kvittot: ditt nummer är inte längre kopplat till något företag. Be den som skickade länken till dig om en ny, och skicka sedan kvittot igen.',

  // Receipts parked behind the company question whose media WhatsApp no
  // longer serves (asked per file, not assumed from an age: #2363 saw a file
  // refused after 11 days). Sent once, at the moment the rest of the parked
  // rows are re-opened (the service window is open then, and only then), so
  // the user learns which files never made it instead of finding out by
  // absence. No retention figure is promised, because we do not know one.
  m20ReceiptsExpired: ({ count }: { count: number }) =>
    count > 1
      ? `${count} äldre kvitton går inte längre att hämta från WhatsApp. Skicka gärna dem igen.`
      : 'Ett äldre kvitto går inte längre att hämta från WhatsApp. Skicka gärna det igen.',

  // The code could not be CHECKED (a database blip), which is not the same
  // as a wrong code: the M2 wording sends a user with a valid code back to
  // the panel for a new one. Neutral, and the code stays valid for a retry.
  m21CodeRetry: () =>
    'Jag kunde inte kontrollera koden just nu. Skicka samma kod igen om en liten stund.',

  // The phone lookup itself failed, so we do not know whether this sender is
  // linked. M21 is the wrong answer here: it talks about a CODE, and most
  // senders hitting this are linked users sending a receipt. Neutral, says
  // nothing about linking, and asks for the same message again.
  m22LookupRetry: () =>
    'Jag kunde inte ta emot ditt meddelande just nu. Skicka det igen om en liten stund.',

  // A question from a company's question list (lib/list-question.ts): the
  // company's name in bold when the person keeps the books of several, the
  // question as it was filed, why it is asked on a line of its own, then a
  // closing line saying a written answer is welcome. Its options go out as
  // reply buttons beside it. listQuestionBody (lib/list-question.ts) keeps
  // the whole within the length an interactive body holds.
  m23ListQuestion: (args: ListQuestionCopyArgs) => listQuestionMessage(args, 'Du kan också svara med egna ord.'),

  // The reply button that closes a list question without an answer. A button
  // title holds at most 20 characters.
  m23ListDontKnow: () => 'Vet inte',

  m24ListAnswered: () => 'Tack! Svaret är sparat.',

  m24ListClosed: () => 'Okej, då släpper jag den frågan.',

  // A reply to a list question that was answered or closed somewhere else.
  m25ListEnded: () => 'Den frågan är redan avklarad, så jag sparar inget nytt svar.',

  m26ListAnswerTooLong: ({ max }: { max: number }) =>
    `Svaret blev för långt. Skriv det gärna kortare, högst ${max} tecken.`,

  // A written reply the reply reader (lib/questions/reply-reader.ts) read as
  // "later": the question stays open and in flight.
  m27ListLater: () => 'Okej, frågan ligger kvar. Svara här när du vet.',

  // A written reply the reply reader read as a question back: its own reply
  // goes out as it came, already cleaned and cut (readReply). The question
  // stays open and in flight.
  m28ListQuestionBack: ({ reply }: { reply: string }) => reply,

  // A file over our own intake cap (graph-api.ts MAX_MEDIA_BYTES). M18's
  // "försök igen" can never come true for it, and the app's Underlag upload
  // has the same cap, so the way forward is a smaller file.
  m29FileTooLarge: ({ maxMb }: { maxMb: number }) =>
    `Filen är för stor. Jag tar emot filer på högst ${maxMb} MB. Skicka en mindre fil, till exempel ett foto av dokumentet eller en PDF med färre sidor.`,

  // A list question in flight that was closed as settled through another
  // door: one sentence, then the note of the close on a line of its own when
  // it has one. listSettledBody (lib/list-question.ts) cleans and cuts the
  // note.
  m30ListSettled: ({ note }: { note?: string | null }) =>
    note ? `Den här frågan är löst, du behöver inte svara.\n${note}` : 'Den här frågan är löst, du behöver inte svara.',

  // A staged operation was linked to a list question the person answered in
  // the chat: one sentence, then the app's address of the review list on a
  // line of its own. listPreparedBody (lib/list-question.ts) builds the
  // address.
  m31ListPrepared: ({ url }: { url: string }) =>
    `Jag har förberett bokföringen efter ditt svar. Den väntar på ditt godkännande i appen:\n${url}`,

  // The chat words "inga frågor" (index.ts): no more questions from the
  // company's question list here. The channel is not paused: receipts and the
  // questions about a receipt go on as before.
  m32QuestionsOff: () =>
    'Okej, jag skickar inga fler frågor om bokföringen här. Kvitton och underlag tar jag emot som vanligt.\n\n' +
    'Skriv *frågor* när du vill ha dem igen.',

  // The chat word "frågor": the questions are on again. Nothing else goes out
  // with it; the next question comes at the next moment one may be sent.
  m33QuestionsOn: () => 'Okej, du får frågor om bokföringen här igen.',

  // Photos sent as an album that WhatsApp delivered only as a notice that an
  // album was sent, never the photos themselves (process-inbound.ts).
  m34AlbumMissing: () =>
    'Bilderna du skickade tillsammans som ett album kom inte fram till mig. Skicka dem en och en, så tar jag emot dem.',
}

const EN: typeof SV = {
  m1Unlinked: () =>
    'Hi! This is *Accounted document intake*, an automated AI service.\n\n' +
    'To link your number: open Accounted, go to *Settings → Connections → WhatsApp* and send the 6-character code here.\n\n' +
    'Type *hjälp* to reach a human.',

  m2BadCode: () =>
    'That code is wrong or has expired. Get a new one under *Settings → Connections → WhatsApp* in Accounted and send it here within 10 minutes.',

  m3Linked: ({ companyName, companyCount = 1, questionList = false }: LinkedTemplateArgs) => {
    const intro = companyName
      ? `Done! Your number is linked to *${companyName}*.`
      : 'Done! Your number is linked to *Accounted*.'
    const tips =
      'Send receipts, invoices, agreements and other post here as a photo or PDF and I will file them where they belong in Accounted: receipts and invoices under *Inkommande*, the rest in *Arkiv*. ' +
      'Two tips: send as a _document_ (the paperclip icon) for full sharpness, and one file per document. Multi-page documents go as PDF.'
    const outro = questionList
      ? 'I am an AI assistant. Type *hjälp* for human support, *stopp* to disconnect and *inga frågor* to skip questions about the bookkeeping.'
      : 'I am an AI assistant. Type *hjälp* for human support, *stopp* to disconnect.'
    const multi =
      companyCount > 1
        ? `You belong to ${companyCount} companies in Accounted. Either pick a default company in the panel, ` +
          'or send one receipt at a time and I will ask which company it belongs to right after each one.\n\n'
        : ''
    return `${intro}\n\n${tips}\n\n${multi}${outro}`
  },

  m4Ack: ({ merchant, amount, date }: LinkedTemplateArgs) => {
    const who = merchant ? `${merchant}, ` : ''
    const when = date ? ` (${date})` : ''
    return `*Receipt received:* ${who}${amount}${when}. It is in Inkommande, review and book it in the app.`
  },

  m4AckEmpty: () =>
    '*Received.* No amount to read, so I am reading the document and filing it where it belongs: receipts under Inkommande, the rest in Arkiv.',

  m4AckUnread: () =>
    '*Received.* It is in Inkommande but was not read automatically, so fill in the amount and date in the app when you book it.',

  m4Duplicate: ({ date, place }: DuplicateCopyArgs) => {
    const where =
      place.kind === 'voucher' && place.voucher
        ? `is booked on ${place.voucher}`
        : place.kind === 'supplier_invoice'
          ? 'is registered as a supplier invoice'
          : place.kind === 'voucher' || place.kind === 'booked'
            ? 'is booked'
            : place.kind === 'document'
              ? 'is in Arkiv'
              : 'is in Inkommande'
    return date ? `Already here: it came in on ${date} and ${where}.` : `Already here, and it ${where}.`
  },

  m5BurstAck: ({ lines }: { lines: string[] }) =>
    `Got *${lines.length}* receipts:\n` +
    lines.map((line, i) => `${i + 1}. ${line}`).join('\n') +
    '\nAll of them are in Inkommande in Accounted.',

  m6CompanyQuestion: ({ count = 1 }: { count?: number }) =>
    count > 1
      ? 'Which company do the receipts belong to?'
      : 'Which company does the receipt belong to?',

  m6CompanyQuestionNumbered: ({ count = 1, options }: { count?: number; options: string[] }) =>
    (count > 1
      ? 'Which company do the receipts belong to?'
      : 'Which company does the receipt belong to?') +
    '\n\n' +
    options.map((name, i) => `${i + 1}. ${name}`).join('\n') +
    '\n\nReply with a number.',

  m6CompanyConfirm: ({ companyName }: { companyName: string }) =>
    `*${companyName}*, noted. I will remember the choice for 8 hours (type *byt* to change).`,

  m6CompanyRetry: ({ options }: { options: string[] }) =>
    `I did not recognise that answer. Reply with a number 1-${options.length}:\n\n` +
    options.map((name, i) => `${i + 1}. ${name}`).join('\n'),

  m6BytPin: () => 'Okay, I will ask which company the next time you send a receipt.',

  m7Representation: ({ ref }: { ref?: string | null } = {}) =>
    `${ref ?? 'This looks like representation.'} For the deduction to hold, the verifikation needs *who attended* (name + company) and *the purpose*.\n\n` +
    'Reply in one message, e.g: _Lunch with Anna Berg (Volvo) and me, contract follow-up_. Reply *nej* if it is not representation.',

  m8RepConfirmed: ({ participants, purpose }: { participants: string; purpose?: string | null }) =>
    `Thanks! Noted: ${participants}${purpose ? ` · Purpose: ${purpose}` : ''}. It follows the receipt when it is booked.`,

  m8RepNeedPurpose: ({ participants }: { participants: string }) =>
    `Thanks! Noted: ${participants}. One more thing: what was the purpose of the meeting? A short line is enough, e.g. _contract follow-up_.`,

  m8RepPartial: () =>
    'Thanks! I saved your reply as a note on the receipt. Check that attendees and purpose came through when you book it in the app.',

  m8RepDenied: () => 'Okay, no representation. The receipt is in Inkommande as usual.',

  m9Resend: ({ ordinal }: { ordinal?: number | null } = {}) =>
    ordinal != null
      ? `Receipt ${ordinal} came through at too low a resolution to read, WhatsApp compresses photos hard. Please send it again as a *document* (paperclip icon -> _Document_) to keep full sharpness.`
      : 'The image came through at too low a resolution to read, WhatsApp compresses photos hard.\n\n' +
        'Please send the same receipt again as a *document*: paperclip icon -> _Document_ -> pick the image. That keeps full sharpness. The receipt stays in Inkommande meanwhile.',

  m9NoteSaved: () =>
    'Thanks! Saved as a note on the receipt. Please send the same receipt again as a *document* (paperclip icon -> _Document_) so I can read the amounts.',

  m10Context: ({ ordinal }: { ordinal?: number | null } = {}) =>
    ordinal != null
      ? `Receipt ${ordinal}: I could not read everything. What was the purchase? Write a short line (e.g. _taxi to client meeting, 240 kr_) and I will save it on the receipt.`
      : '*File received*, but I could not read everything. What was the purchase? Write a short line (e.g. _taxi to client meeting, 240 kr_) and I will save it on the receipt.',

  m10ContextConfirm: () => 'Thanks! Saved as a note on the receipt.',

  m11Stop: () =>
    'Okay, I am pausing and will stop replying here. Your number stays linked but I will not receive anything more. Your documents in Accounted are not affected.\n\n' +
    'Send *start* whenever you want to activate again, or disconnect the number entirely under *Settings → Connections → WhatsApp* in Accounted.',

  m12Start: () => 'Welcome back! Your number is active again, send receipts whenever you like.',

  m13Help: () =>
    'You reach a human at *support@accounted.se*, we reply on weekdays, usually the same day. Please mention which company it concerns.\n\n' +
    'Here in the chat I otherwise receive receipts and documents (photo or PDF).',

  m14Voice: () =>
    'I cannot listen to voice messages yet. Send the receipt as a photo or PDF, or write a short line of text.',

  m15Unsupported: () =>
    'I can receive images, PDFs and Office documents (image max 5 MB), not audio or video. Send the document as a photo or PDF.',

  m16Fallback: () =>
    'I am an automated document intake and cannot answer questions here in the chat. Send a receipt, an invoice or an agreement (photo/PDF) and I will handle it, or type *hjälp* for human support.',

  m17RateLimited: ({ minutes = 10 }: LinkedTemplateArgs) =>
    `That was a lot of files in a short time, I am pausing intake for a bit. Try again in about ${minutes} minutes.`,

  m17RateLimitedDay: () =>
    'This company has reached its daily limit for received files. I will accept more tomorrow, or upload directly in the app under *Inkommande* to get them in now.',

  m18Error: () =>
    'Something went wrong receiving the file. Try again in a moment, or upload the receipt directly in the app under *Inkommande*. Type *hjälp* if it keeps happening.',

  m19NoCompany: () =>
    'I could not assign the receipt to any company. Open Accounted and check the WhatsApp linking under *Settings → Connections → WhatsApp*, then send the receipt again.',

  m19NoCompanyLink: () =>
    'I could not take the receipt: your number is no longer linked to a company. Ask the person who sent you the link for a new one, then send the receipt again.',

  m20ReceiptsExpired: ({ count }: { count: number }) =>
    count > 1
      ? `${count} older receipts can no longer be fetched from WhatsApp. Please send them again.`
      : 'One older receipt can no longer be fetched from WhatsApp. Please send it again.',

  m21CodeRetry: () =>
    'I could not check the code just now. Send the same code again in a moment.',

  m22LookupRetry: () =>
    'I could not receive your message just now. Please send it again in a moment.',

  m23ListQuestion: (args: ListQuestionCopyArgs) => listQuestionMessage(args, 'You can also answer in your own words.'),

  m23ListDontKnow: () => 'Do not know',

  m24ListAnswered: () => 'Thanks! Your answer is saved.',

  m24ListClosed: () => 'Okay, I will let that question go.',

  m25ListEnded: () => 'That question is already settled, so I am not saving a new answer.',

  m26ListAnswerTooLong: ({ max }: { max: number }) =>
    `That answer is too long. Please write it shorter, at most ${max} characters.`,

  m27ListLater: () => 'Okay, the question stays open. Answer here when you know.',

  m28ListQuestionBack: ({ reply }: { reply: string }) => reply,

  m29FileTooLarge: ({ maxMb }: { maxMb: number }) =>
    `The file is too large. I accept files of at most ${maxMb} MB. Send a smaller file, for example a photo of the document or a PDF with fewer pages.`,

  m30ListSettled: ({ note }: { note?: string | null }) =>
    note ? `This question is settled, you do not need to answer.\n${note}` : 'This question is settled, you do not need to answer.',

  m31ListPrepared: ({ url }: { url: string }) =>
    `I have prepared the bookkeeping from your answer. It is waiting for your approval in the app:\n${url}`,

  m32QuestionsOff: () =>
    'Okay, I will not send any more questions about the bookkeeping here. I still receive receipts and documents as usual.\n\n' +
    'Type *frågor* when you want them again.',

  m33QuestionsOn: () => 'Okay, you will get questions about the bookkeeping here again.',

  m34AlbumMissing: () =>
    'The photos you sent together as an album did not reach me. Send them one at a time and I will receive them.',
}

const COPY: Record<BotLocale, typeof SV> = { sv: SV, en: EN }

export function botCopy(locale: BotLocale = 'sv'): typeof SV {
  return COPY[locale] ?? SV
}
