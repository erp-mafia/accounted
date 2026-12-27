'use client'

import { useMemo, useRef, useState } from 'react'
import { useForm, Controller } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { FormSubmitRow } from '@/components/common/FormSubmitRow'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { CheckCircleIcon, XCircleIcon } from '@/components/icons'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { serverErrorMessage } from '@/lib/browser/panel-request'
import { peppolLookupRefusalMessage } from '@/lib/customers/peppol-lookup-refusal'
import {
  EMAIL_PATTERN,
  MAX_INVOICE_EMAIL_COPY_RECIPIENTS,
  parseInvoiceRecipientText,
} from '@/lib/invoices/email-recipients'
import {
  PERSONAL_NUMBER_INPUT_RE,
  UNDECRYPTABLE_PERSONAL_NUMBER_MASK,
  isMaskedPersonalNumber,
} from '@/lib/customers/mask-personal-number'
import {
  isOrgNumberRefusedOnIndividual,
  isPersonalNumberOrgNumberDisallowed,
} from '@/lib/invariants/personal-number-shape'
import { registryFormFill, type RegistryFormField } from '@/lib/parties/registry-form-fill'
import { useRegistryAutofill } from '@/components/parties/use-registry-autofill'
import { RegistryAutofillNote } from '@/components/parties/RegistryAutofillNote'
import {
  COUNTRY_CONSISTENCY_MESSAGES,
  checkCountryConsistency,
  getCountryOptions,
  normalizeCountryCode,
} from '@/lib/vat/country-codes'
import { addressHasState } from '@/lib/invoices/postal-address'
import type { CreateCustomerInput } from '@/types'
import { CONSUMER_INVOICE_MAX_DAYS } from '@/lib/invoices/consumer-credit'
import { useSendOrderWays } from '@/components/invoices/send-order/use-send-order'
import { useNoMailDomains } from '@/components/invoices/use-no-mail-domains'
import { DIGITAL_MAILBOX_PROVIDER_NAMES } from '@/lib/digital-mailboxes/sending-status'
import { hasOrderToChoose, parseSendWay, type SendOrderWay } from '@/lib/invoices/send-order'
import { CUSTOMER_PEPPOL_ID_MESSAGES, parseCustomerPeppolId } from '@/lib/invoices/peppol-identifiers'
import { canHoldServicesSuppliedAbroad } from '@/lib/vat/services-supplied-abroad'

/**
 * What the register may fill on a Swedish company's org number. No VAT
 * number: the form shows no VAT field for a Swedish customer, and nothing
 * lands in a field the person cannot see (the row gets it from "Hämta
 * uppgifter" on the customer page, with provenance).
 */
const REGISTRY_FIELDS: readonly RegistryFormField[] = ['name', 'email', 'phone', 'address_line1', 'address_line2', 'postal_code', 'city']

/** Skickas som: the select's value for "follow the company's order", stored as null. */
const FOLLOW_COMPANY_ORDER = 'company'

interface CustomerFormProps {
  onSubmit: (data: CreateCustomerInput) => Promise<void>
  isLoading: boolean
  initialData?: Partial<CreateCustomerInput>
  /** Set by a host that owns the primary (a drawer's fixed footer): the form takes this id and renders no submit row of its own; the host's button submits it through the `form` attribute. */
  formId?: string
  /** Why the host's save was refused, said beside the form's own Spara (FormSubmitRow). */
  failure?: string | null
}

export default function CustomerForm({
  onSubmit,
  isLoading,
  initialData,
  formId,
  failure = null,
}: CustomerFormProps) {
  const { canWrite } = useCanWrite()
  const { toast } = useToast()
  const t = useTranslations('form_customer')
  const tWays = useTranslations('invoice_send_order')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  // Skickas som lists the ways this company can use, the same answer the
  // invoice editor and the send order list read.
  const sendWays = useSendOrderWays()
  const countryOptions = useMemo(() => getCountryOptions(locale), [locale])
  const [isValidatingVat, setIsValidatingVat] = useState(false)
  // A check that failed says so under the VAT field (RowFailure), never in a toast.
  const [vatFailure, setVatFailure] = useState<string | null>(null)
  const [vatValidationResult, setVatValidationResult] = useState<{
    valid: boolean
    name?: string
  } | null>(null)
  // Peppol-id "Sök": the org number looked up as 0007:<orgnr> through the
  // instance's access point; the answer says whether it receives e-fakturor.
  const [isLookingUpPeppol, setIsLookingUpPeppol] = useState(false)
  const [peppolLookup, setPeppolLookup] = useState<{
    reachable: boolean
    peppolId: string
    orgNumber: string
    fieldValue: string
    reasonCode?: string
    filled: boolean
  } | null>(null)
  // A lookup that failed, said under the field it was for (not in a toast),
  // while the form still holds the org number it was asked for.
  const [peppolLookupFailure, setPeppolLookupFailure] = useState<{ orgNumber: string; message: string } | null>(null)
  // The latest lookup: an answer to an earlier click is dropped.
  const peppolLookupRequest = useRef(0)

  const schema = useMemo(() => z.object({
    name: z.string().min(1, t('name_required')),
    customer_type: z.enum(['individual', 'swedish_business', 'eu_business', 'non_eu_business']),
    customer_number: z.string().trim().max(32, t('customer_number_too_long')).optional(),
    contact_person: z.string().max(200, t('contact_person_too_long')).optional(),
    email: z.string().email(t('email_invalid')).optional().or(z.literal('')),
    phone: z.string().optional(),
    invoice_email_cc_addresses: z.string().optional(),
    invoice_email_bcc_addresses: z.string().optional(),
    address_line1: z.string().optional(),
    address_line2: z.string().optional(),
    postal_code: z.string().optional(),
    city: z.string().optional(),
    address_state: z.string().optional(),
    // ISO 3166-1 alpha-2. A row from before 2026-09 can still carry a name
    // the backfill could not map; it is shown as-is in the picker and has to
    // be replaced before the form saves.
    country: z.string().refine((v) => normalizeCountryCode(v) !== null, t('country_invalid')),
    org_number: z.string().optional(),
    vat_number: z.string().optional(),
    // Accepts a plaintext personnummer or either mask the API returns. The
    // '********-????' placeholder has to pass: it is what a row whose stored
    // value cannot be decrypted renders as, and rejecting it here blocked the
    // whole edit dialog, so the customer's name and address became unsavable
    // over a field the user could not fix.
    personal_number: z
      .string()
      .regex(PERSONAL_NUMBER_INPUT_RE, t('personal_number_invalid'))
      .optional()
      .or(z.literal('')),
    language: z.enum(['sv', 'en']).optional(),
    // 0 is a real value (betalning direkt). The old min(1) made the form
    // unsavable on "0" with no message at all (issue #2070); now the rule is
    // whole days 0-365 and the field says so when it does not hold.
    default_payment_terms: z
      .number({ message: t('payment_terms_invalid') })
      .int(t('payment_terms_invalid'))
      .min(0, t('payment_terms_invalid'))
      .max(365, t('payment_terms_invalid')),
    invoice_reference: z.string().max(200, t('invoice_reference_too_long')).optional(),
    invoice_marking: z.string().max(200, t('invoice_marking_too_long')).optional(),
    invoice_send_way: z.string().optional(),
    peppol_id: z.string().optional(),
    services_supplied_abroad: z.boolean().optional(),
    notes: z.string().optional(),
  }).superRefine((customer, ctx) => {
    // Konsumentkreditlagen (2026:1011): an invoice to a private person is
    // due within 50 days, so the card cannot ask for more.
    if (customer.customer_type === 'individual' && customer.default_payment_terms > CONSUMER_INVOICE_MAX_DAYS) {
      ctx.addIssue({
        code: 'custom',
        path: ['default_payment_terms'],
        message: t('payment_terms_private_max', { days: CONSUMER_INVOICE_MAX_DAYS }),
      })
    }
    // Country vs customer type vs VAT prefix (#2025): an EU customer with
    // land Sverige got reverse charge and nothing objected until the
    // periodisk sammanställning, after the invoice was sent. The API refuses
    // the same combinations with a 400; saying it here keeps the fix one
    // click away instead of one failed save away.
    const countryIssue = checkCountryConsistency({
      partyType: customer.customer_type,
      country: customer.country,
      vatNumber: customer.vat_number,
    })
    if (countryIssue) {
      ctx.addIssue({
        code: 'custom',
        path: ['country'],
        message: COUNTRY_CONSISTENCY_MESSAGES[countryIssue][locale],
      })
    }
    // A Swedish enskild firma's org number IS the owner's personnummer, so it
    // is accepted here and masked in the lists. Only a foreign business, which
    // cannot have one at all, still refuses it (same predicate as the API).
    if (isPersonalNumberOrgNumberDisallowed(customer.customer_type, customer.org_number)) {
      ctx.addIssue({
        code: 'custom',
        path: ['org_number'],
        message: t('org_number_looks_personal'),
      })
    }
    const cc = parseInvoiceRecipientText(customer.invoice_email_cc_addresses ?? '')
    const bcc = parseInvoiceRecipientText(customer.invoice_email_bcc_addresses ?? '')
    for (const [field, addresses] of [
      ['invoice_email_cc_addresses', cc],
      ['invoice_email_bcc_addresses', bcc],
    ] as const) {
      const invalid = addresses.find((address) => !EMAIL_PATTERN.test(address))
      if (invalid) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: t('invoice_email_invalid', { address: invalid }),
        })
      }
    }
    if (cc.length + bcc.length > MAX_INVOICE_EMAIL_COPY_RECIPIENTS) {
      ctx.addIssue({
        code: 'custom',
        path: ['invoice_email_cc_addresses'],
        message: t('invoice_email_too_many', { count: MAX_INVOICE_EMAIL_COPY_RECIPIENTS }),
      })
    }
    // The API's own parser, so the form refuses what the save would.
    const peppolId = customer.peppol_id?.trim()
    const parsedPeppolId = peppolId ? parseCustomerPeppolId(peppolId) : null
    if (parsedPeppolId && !parsedPeppolId.ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['peppol_id'],
        message: CUSTOMER_PEPPOL_ID_MESSAGES[parsedPeppolId.issue][locale],
      })
    }
  }), [t, locale])

  type FormData = z.infer<typeof schema>

  const {
    register,
    handleSubmit,
    watch,
    control,
    getValues,
    setValue,
    formState: { errors },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: initialData?.name || '',
      customer_type: initialData?.customer_type || 'swedish_business',
      customer_number: initialData?.customer_number || '',
      contact_person: initialData?.contact_person ?? '',
      email: initialData?.email || '',
      phone: initialData?.phone || '',
      invoice_email_cc_addresses: initialData?.invoice_email_cc_addresses?.join('\n') ?? '',
      invoice_email_bcc_addresses: initialData?.invoice_email_bcc_addresses?.join('\n') ?? '',
      address_line1: initialData?.address_line1 || '',
      address_line2: initialData?.address_line2 || '',
      postal_code: initialData?.postal_code || '',
      city: initialData?.city || '',
      address_state: initialData?.address_state || '',
      country: normalizeCountryCode(initialData?.country) ?? initialData?.country ?? 'SE',
      org_number: initialData?.org_number || '',
      vat_number: initialData?.vat_number || '',
      personal_number: initialData?.personal_number || '',
      language: initialData?.language || 'sv',
      // ?? not ||: a stored 0 (betalning direkt) must not reopen as 30.
      default_payment_terms: initialData?.default_payment_terms ?? 30,
      invoice_reference: initialData?.invoice_reference ?? '',
      invoice_marking: initialData?.invoice_marking ?? '',
      invoice_send_way: initialData?.invoice_send_way ?? FOLLOW_COMPANY_ORDER,
      peppol_id: initialData?.peppol_id ?? '',
      services_supplied_abroad: initialData?.services_supplied_abroad === true,
      notes: initialData?.notes || '',
    },
  })

  // The email as last left (and as stored): a domain that takes no mail is
  // said under the field, a warning only (useNoMailDomains). Another
  // customer handed to the same form starts again from its stored address.
  const storedEmail = initialData?.email ?? ''
  const [leftEmail, setLeftEmail] = useState({ stored: storedEmail, value: storedEmail })
  if (leftEmail.stored !== storedEmail) setLeftEmail({ stored: storedEmail, value: storedEmail })
  const noMailDomains = useNoMailDomains([leftEmail.stored === storedEmail ? leftEmail.value : storedEmail])

  const customerType = watch('customer_type')
  const vatNumber = watch('vat_number')
  const orgNumber = watch('org_number')
  const peppolId = watch('peppol_id')
  // A complete org number of a Swedish company is looked up in SCB's
  // register once, and the fields it knows are filled where nothing has
  // been typed (issue #2218). Never for a privatperson's personnummer, and
  // quiet when the environment has no SCB credentials.
  const autofill = useRegistryAutofill({
    orgNumber,
    enabled: canWrite && customerType === 'swedish_business',
    initialOrgNumber: initialData?.org_number,
    apply: (now, before) => {
      const v = getValues()
      const patch = registryFormFill(
        {
          name: v.name ?? '',
          email: v.email ?? '',
          phone: v.phone ?? '',
          address_line1: v.address_line1 ?? '',
          address_line2: v.address_line2 ?? '',
          postal_code: v.postal_code ?? '',
          city: v.city ?? '',
          vat_number: v.vat_number ?? '',
        },
        now,
        before,
        REGISTRY_FIELDS,
      )
      for (const [field, value] of Object.entries(patch)) {
        setValue(field as RegistryFormField, value ?? '', { shouldDirty: true, shouldValidate: true })
      }
      return Object.keys(patch)
    },
  })
  const countryValue = watch('country')
  // A stored value the picker does not list (an unmapped legacy name, or a
  // code outside the curated list) still has to be visible, or the field
  // would look empty while holding something.
  const countryValueUnlisted =
    countryValue && !countryOptions.some((option) => option.code === countryValue)
  // A US or Canadian address names its state or province (lib/invoices/postal-address.ts).
  const showAddressState = addressHasState(countryValue)
  // The stored value could not be decrypted. The field is editable (typing a
  // fresh personnummer replaces it); say so, because the placeholder on its own
  // reads like a rendering fault.
  const personalNumberUnreadable = watch('personal_number') === UNDECRYPTABLE_PERSONAL_NUMBER_MASK
  // Skickas som: shown when the company has ways to choose between, or the
  // card already holds one. A stored way the company can no longer use stays
  // listed, so the field never looks unset while it holds something.
  const savedSendWay = parseSendWay(initialData?.invoice_send_way)
  const sendWayOptions: SendOrderWay[] = [...(sendWays ?? [])]
  if (savedSendWay && !sendWayOptions.includes(savedSendWay)) sendWayOptions.push(savedSendWay)
  const showSendWay = savedSendWay !== null || (sendWays !== null && hasOrderToChoose(sendWays))
  const sendWayName = (way: SendOrderWay) =>
    way === 'peppol' ? tWays('way_peppol') : way === 'email' ? tWays('way_email') : DIGITAL_MAILBOX_PROVIDER_NAMES[way]
  // Peppol-ID: asked for when the company sends e-fakturor and the customer
  // is a business, and always shown while the card holds one.
  const showPeppolId =
    Boolean(initialData?.peppol_id) || (sendWays?.includes('peppol') === true && customerType !== 'individual')
  // Tjänster utomlands (ML 6 kap. 58-59 §§): asked only of a private person
  // living outside the EU, the one card that can carry it.
  const showServicesAbroad = canHoldServicesSuppliedAbroad(customerType, countryValue)

  const handleLookupPeppol = async () => {
    if (!orgNumber?.trim()) return

    const requestId = ++peppolLookupRequest.current
    const requestedOrgNumber = orgNumber
    const peppolIdAtClick = getValues('peppol_id') ?? ''
    // An answer counts only for the click that is still the latest and for
    // the org number the form still holds: a number edited while the lookup
    // ran must not receive the previous number's Peppol id.
    const isCurrent = () =>
      requestId === peppolLookupRequest.current && getValues('org_number') === requestedOrgNumber

    setIsLookingUpPeppol(true)
    setPeppolLookup(null)
    setPeppolLookupFailure(null)

    try {
      const response = await fetch('/api/customers/peppol-lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ org_number: requestedOrgNumber }),
      })
      const result = await response.json().catch(() => null) as
        | { data?: { reachable: boolean; peppol_id: string; reason_code?: string } }
        | null

      if (!isCurrent()) return

      if (!response.ok || !result?.data) {
        setPeppolLookupFailure({
          orgNumber: requestedOrgNumber,
          // The refusal of a number the route will not look up (a personnummer:
          // a sole trader receives on a GLN) keeps the sentence the route wrote.
          // The sandbox refusal carries its English sentence in error_en, a
          // structured error in message_en: both in the language the form reads.
          message:
            peppolLookupRefusalMessage(result, locale) ?? serverErrorMessage(result, response.status, locale),
        })
        return
      }

      // A Peppol id the user typed while the lookup ran is kept, and the
      // result line then says so instead of "filled in".
      const currentPeppolId = getValues('peppol_id') ?? ''
      const filled = result.data.reachable && currentPeppolId === peppolIdAtClick
      if (filled) {
        setValue('peppol_id', result.data.peppol_id, { shouldDirty: true, shouldValidate: true })
      }
      setPeppolLookup({
        reachable: result.data.reachable,
        peppolId: result.data.peppol_id,
        orgNumber: requestedOrgNumber,
        fieldValue: filled ? result.data.peppol_id : currentPeppolId,
        reasonCode: result.data.reason_code,
        filled,
      })
    } catch (error) {
      if (!isCurrent()) return
      // The request never reached an answer (offline, aborted): said under the field.
      setPeppolLookupFailure({ orgNumber: requestedOrgNumber, message: getErrorMessage(error, { locale }) })
    } finally {
      if (requestId === peppolLookupRequest.current) setIsLookingUpPeppol(false)
    }
  }

  const handleValidateVat = async () => {
    if (!vatNumber) return

    setIsValidatingVat(true)
    setVatValidationResult(null)
    setVatFailure(null)

    try {
      const response = await fetch('/api/vat/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vat_number: vatNumber }),
      })

      const result = await response.json()

      if (!response.ok) {
        // Map the parsed body plus the status: on this path `result.error` is
        // the canonical envelope OBJECT (the route is withRouteContext), and
        // rendering it as a toast description would crash the React render.
        setVatFailure(`${t('vat_failed_title')}: ${getErrorMessage(result, { statusCode: response.status })}`)
        return
      }

      if (result.unavailable) {
        // No verdict from VIES: leave the button neutral, not a red cross.
        setVatFailure(`${t('vat_error_title')}: ${t('vat_unavailable_description')}`)
        return
      }

      setVatValidationResult({
        valid: result.valid,
        name: result.name,
      })

      if (result.valid && result.name) {
        toast({
          title: t('vat_verified_title'),
          description: t('vat_verified_description', { name: result.name }),
        })
      } else if (!result.valid) {
        setVatFailure(`${t('vat_failed_title')}: ${getErrorMessage(result, { locale: locale, fallback: t('vat_failed_default') })}`)
      }
    } catch {
      setVatFailure(t('vat_error_title'))
    } finally {
      setIsValidatingVat(false)
    }
  }

  const onFormSubmit = (data: FormData) => {
    const {
      invoice_email_cc_addresses: ccText,
      invoice_email_bcc_addresses: bccText,
      ...customerData
    } = data
    const isEditing = initialData !== undefined
    const payload: CreateCustomerInput = {
      // email goes as typed: the API schemas read '' as "no email" on create
      // and as a clear on update.
      ...customerData,
      // NULL means never configured and lets a migration enrich the row.
      // Empty values on an existing row are explicit clears and survive sync.
      contact_person: data.contact_person?.trim() || (isEditing ? '' : null),
      // Blank is none; on an edit, null clears a stored value.
      invoice_reference: data.invoice_reference?.trim() || null,
      invoice_marking: data.invoice_marking?.trim() || null,
      // Follow the company's order is null; on an edit, null clears a stored way.
      invoice_send_way: parseSendWay(data.invoice_send_way),
      // Blank is none (e-fakturor go to the org number); on an edit, null clears a stored ID.
      peppol_id: data.peppol_id?.trim() || null,
      // Hidden unless the card can carry it: a choice left ticked on a type
      // or country that cannot is not sent as one.
      services_supplied_abroad:
        canHoldServicesSuppliedAbroad(data.customer_type, data.country) && data.services_supplied_abroad === true,
      // Asked for only in a country that has states; a value left over from
      // one is cleared, like the org number below. Blank is none.
      address_state: addressHasState(data.country) ? data.address_state?.trim() ?? '' : '',
      personal_number: data.personal_number || null,
      invoice_email_cc_addresses: ccText
        ? parseInvoiceRecipientText(ccText)
        : isEditing ? [] : null,
      invoice_email_bcc_addresses: bccText
        ? parseInvoiceRecipientText(bccText)
        : isEditing ? [] : null,
    }
    // A mask means "unchanged", whichever form it is. Sending it would be
    // harmless (the route ignores masks too) but omitting it keeps the intent
    // legible in the request body.
    if (isMaskedPersonalNumber(data.personal_number)) {
      delete payload.personal_number
    }
    // The org number field is hidden for a privatperson, so a value left over
    // from a business type is not the user's input and is cleared, not sent
    // to be refused. A personnummer there is sent: the API moves it into
    // personal_number.
    if (isOrgNumberRefusedOnIndividual(data.customer_type, data.org_number)) {
      payload.org_number = ''
    }
    onSubmit(payload)
  }

  return (
    <form id={formId} onSubmit={handleSubmit(onFormSubmit)} className="space-y-6">
      {/* Customer Type */}
      <div className="space-y-2">
        <Label>{t('type_label')}</Label>
        <Controller
          name="customer_type"
          control={control}
          render={({ field }) => (
            <Select value={field.value} onValueChange={(v) => { if (v) field.onChange(v) }}>
              <SelectTrigger>
                <SelectValue placeholder={t('type_placeholder')} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="individual">{t('type_individual')}</SelectItem>
                <SelectItem value="swedish_business">{t('type_swedish_business')}</SelectItem>
                <SelectItem value="eu_business">{t('type_eu_business')}</SelectItem>
                <SelectItem value="non_eu_business">{t('type_non_eu_business')}</SelectItem>
              </SelectContent>
            </Select>
          )}
        />
        <p className="text-xs text-muted-foreground">
          {t('type_hint')}
        </p>
      </div>

      {/* Identification first: on a Swedish company's org number the register fills the rest */}
      {customerType === 'individual' ? (
        <div className="space-y-2">
          <Label htmlFor="personal_number">{t('personal_number_label')}</Label>
          <Input
            id="personal_number"
            placeholder={t('personal_number_placeholder')}
            {...register('personal_number')}
          />
          {errors.personal_number ? (
            <p className="text-sm text-destructive">{errors.personal_number.message}</p>
          ) : personalNumberUnreadable ? (
            <AttnLine>{t('personal_number_unreadable')}</AttnLine>
          ) : null}
        </div>
      ) : (
        <>
          <div className="space-y-2">
            <Label htmlFor="org_number">{t('org_number_label')}</Label>
            <Input
              id="org_number"
              placeholder={t('org_number_placeholder')}
              {...register('org_number')}
            />
            {errors.org_number ? (
              <p className="text-sm text-destructive">{errors.org_number.message}</p>
            ) : (
              <RegistryAutofillNote state={autofill} />
            )}
          </div>

          {(customerType === 'eu_business' || customerType === 'non_eu_business') && (
            <div className="space-y-2">
              <Label htmlFor="vat_number">{t('vat_label')}</Label>
              <div className="flex gap-2">
                <Input
                  id="vat_number"
                  placeholder={customerType === 'eu_business' ? t('vat_placeholder_eu') : t('vat_placeholder_se')}
                  {...register('vat_number')}
                  className="flex-1"
                />
                {customerType === 'eu_business' && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleValidateVat}
                    disabled={!vatNumber}
                    loading={isValidatingVat}
                  >
                    {isValidatingVat ? null : vatValidationResult?.valid ? (
                      <CheckCircleIcon className="h-4 w-4 text-success" />
                    ) : vatValidationResult?.valid === false ? (
                      <XCircleIcon className="h-4 w-4 text-destructive" />
                    ) : (
                      t('vat_verify')
                    )}
                  </Button>
                )}
              </div>
              <RowFailure>{vatFailure}</RowFailure>
              {customerType === 'eu_business' && (
                <p className="text-xs text-muted-foreground">
                  {t('vat_hint_eu')}
                </p>
              )}
            </div>
          )}
        </>
      )}

      {/* Name */}
      <div className="space-y-2">
        <Label htmlFor="name">{t('name_label')}</Label>
        <Input
          id="name"
          placeholder={t('name_placeholder')}
          {...register('name')}
        />
        {errors.name && (
          <p className="text-sm text-destructive">{errors.name.message}</p>
        )}
      </div>

      {/* Customer number */}
      <div className="space-y-2">
        <Label htmlFor="customer_number" optional>{t('customer_number_label')}</Label>
        <Input
          id="customer_number"
          placeholder={t('customer_number_placeholder')}
          {...register('customer_number')}
        />
        {errors.customer_number ? (
          <p className="text-sm text-destructive">{errors.customer_number.message}</p>
        ) : (
          <p className="text-xs text-muted-foreground">{t('customer_number_hint')}</p>
        )}
      </div>

      {/* Contact */}
      <div className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="contact_person" optional>{t('contact_person_label')}</Label>
          <Input
            id="contact_person"
            placeholder={t('contact_person_placeholder')}
            {...register('contact_person')}
          />
          {errors.contact_person && (
            <p className="text-sm text-destructive">{errors.contact_person.message}</p>
          )}
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="email" optional>{t('email_label')}</Label>
            <Input
              id="email"
              type="email"
              placeholder={t('email_placeholder')}
              {...register('email', { onBlur: (event) => setLeftEmail({ stored: storedEmail, value: event.target.value }) })}
            />
            {errors.email ? (
              <p className="text-sm text-destructive">{errors.email.message}</p>
            ) : noMailDomains.length > 0 ? (
              // data-ph-mask: the domain is the customer's.
              <p className="text-xs text-attn" data-ph-mask="">
                {t('email_domain_no_mail', { domain: noMailDomains[0] })}
              </p>
            ) : null}
          </div>
          <div className="space-y-2">
            <Label htmlFor="phone" optional>{t('phone_label')}</Label>
            <Input
              id="phone"
              placeholder={t('phone_placeholder')}
              {...register('phone')}
            />
          </div>
        </div>
      </div>

      {/* Customer-specific invoice recipients */}
      <div className="space-y-4">
        <h3 className="text-sm">{t('invoice_email_section')}</h3>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="invoice_email_cc_addresses" optional>{t('invoice_email_cc_label')}</Label>
            <Textarea
              id="invoice_email_cc_addresses"
              rows={3}
              placeholder={t('invoice_email_placeholder')}
              {...register('invoice_email_cc_addresses')}
            />
            {errors.invoice_email_cc_addresses && (
              <p className="text-sm text-destructive">{errors.invoice_email_cc_addresses.message}</p>
            )}
          </div>
          <div className="space-y-2">
            <Label htmlFor="invoice_email_bcc_addresses" optional>{t('invoice_email_bcc_label')}</Label>
            <Textarea
              id="invoice_email_bcc_addresses"
              rows={3}
              placeholder={t('invoice_email_placeholder')}
              {...register('invoice_email_bcc_addresses')}
            />
            {errors.invoice_email_bcc_addresses && (
              <p className="text-sm text-destructive">{errors.invoice_email_bcc_addresses.message}</p>
            )}
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{t('invoice_email_hint')}</p>
      </div>

      {/* Address */}
      <div className="space-y-4">
        <h3>{t('address_section')}</h3>
        <div className="space-y-2">
          <Label htmlFor="address_line1" optional>{t('street_label')}</Label>
          <Input
            id="address_line1"
            placeholder={t('street_placeholder')}
            {...register('address_line1')}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="address_line2" optional>{t('address_line2_label')}</Label>
          <Input
            id="address_line2"
            placeholder={t('address_line2_placeholder')}
            {...register('address_line2')}
          />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="space-y-2">
            <Label htmlFor="postal_code" optional>{t('postal_label')}</Label>
            <Input
              id="postal_code"
              placeholder={t('postal_placeholder')}
              {...register('postal_code')}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="city" optional>{t('city_label')}</Label>
            <Input
              id="city"
              placeholder={t('city_placeholder')}
              {...register('city')}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="country">{t('country_label')}</Label>
            <Controller
              name="country"
              control={control}
              render={({ field }) => (
                <Select value={field.value} onValueChange={(v) => { if (v) field.onChange(v) }}>
                  <SelectTrigger id="country">
                    <SelectValue placeholder={t('country_placeholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {countryValueUnlisted && (
                      <SelectItem value={countryValue}>
                        {normalizeCountryCode(countryValue)
                          ? countryValue
                          : t('country_unknown_option', { value: countryValue })}
                      </SelectItem>
                    )}
                    {countryOptions.map((option) => (
                      <SelectItem key={option.code} value={option.code}>
                        {locale === 'en' ? option.nameEn : option.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
            {errors.country && (
              <p className="text-sm text-destructive">{errors.country.message}</p>
            )}
          </div>
        </div>
        {showAddressState && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="space-y-2">
              <Label htmlFor="address_state" optional>
                {normalizeCountryCode(countryValue) === 'CA' ? t('address_province_label') : t('address_state_label')}
              </Label>
              <Input
                id="address_state"
                maxLength={100}
                placeholder={normalizeCountryCode(countryValue) === 'CA' ? 'ON' : 'WA'}
                {...register('address_state')}
              />
            </div>
          </div>
        )}
        {showServicesAbroad && (
          <div className="space-y-2">
            <Controller
              name="services_supplied_abroad"
              control={control}
              render={({ field }) => (
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={field.value === true}
                    onCheckedChange={(value) => field.onChange(value === true)}
                  />
                  <span>{t('services_abroad_label')}</span>
                </label>
              )}
            />
            <p className="text-xs text-muted-foreground">{t('services_abroad_hint')}</p>
          </div>
        )}
      </div>

      {/* Payment terms */}
      <div className="space-y-2">
        <Label htmlFor="payment_terms">{t('payment_terms_label')}</Label>
        <Input
          id="payment_terms"
          type="number"
          min={0}
          max={365}
          step={1}
          {...register('default_payment_terms', { valueAsNumber: true })}
        />
        <p className="text-xs text-muted-foreground">{t('payment_terms_help')}</p>
        {errors.default_payment_terms && (
          <p className="text-sm text-destructive">{errors.default_payment_terms.message}</p>
        )}
      </div>

      {/* Fakturareferens: Er referens on new invoices (crm#1200) */}
      <div className="space-y-2">
        <Label htmlFor="invoice_reference" optional>{t('invoice_reference_label')}</Label>
        <Input
          id="invoice_reference"
          placeholder={t('invoice_reference_placeholder')}
          {...register('invoice_reference')}
        />
        {errors.invoice_reference ? (
          <p className="text-sm text-destructive">{errors.invoice_reference.message}</p>
        ) : (
          <p className="text-xs text-muted-foreground">{t('invoice_reference_hint')}</p>
        )}
      </div>

      {/* Märkning: Märkning on new invoices (crm#1477) */}
      <div className="space-y-2">
        <Label htmlFor="invoice_marking" optional>{t('invoice_marking_label')}</Label>
        <Input
          id="invoice_marking"
          placeholder={t('invoice_marking_placeholder')}
          {...register('invoice_marking')}
        />
        {errors.invoice_marking ? (
          <p className="text-sm text-destructive">{errors.invoice_marking.message}</p>
        ) : (
          <p className="text-xs text-muted-foreground">{t('invoice_marking_hint')}</p>
        )}
      </div>

      {/* Invoice language */}
      <div className="space-y-2">
        <Label>{t('language_label')}</Label>
        <Controller
          name="language"
          control={control}
          render={({ field }) => (
            <Select value={field.value ?? 'sv'} onValueChange={(v) => { if (v) field.onChange(v) }}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="sv">{t('language_sv')}</SelectItem>
                <SelectItem value="en">{t('language_en')}</SelectItem>
              </SelectContent>
            </Select>
          )}
        />
        <p className="text-xs text-muted-foreground">{t('language_hint')}</p>
      </div>

      {/* Skickas som: the way the invoice editor picks first for this customer */}
      {showSendWay && (
        <div className="space-y-2">
          <Label>{t('send_way_label')}</Label>
          <Controller
            name="invoice_send_way"
            control={control}
            render={({ field }) => (
              <Select value={field.value || FOLLOW_COMPANY_ORDER} onValueChange={(v) => { if (v) field.onChange(v) }}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={FOLLOW_COMPANY_ORDER}>{t('send_way_company')}</SelectItem>
                  {sendWayOptions.map((way) => (
                    <SelectItem key={way} value={way}>{sendWayName(way)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
          <p className="text-xs text-muted-foreground">{t('send_way_hint')}</p>
        </div>
      )}

      {/* Peppol-ID: where e-fakturor to this customer go instead of the org number */}
      {showPeppolId && (
        <div className="space-y-2">
          <Label htmlFor="peppol_id" optional>{t('peppol_id_label')}</Label>
          <div className="flex gap-2">
            <Input
              id="peppol_id"
              autoComplete="off"
              spellCheck={false}
              {...register('peppol_id')}
              className="flex-1"
            />
            {canWrite && (
              <Button
                type="button"
                variant="outline"
                onClick={() => void handleLookupPeppol()}
                disabled={!orgNumber?.trim()}
                loading={isLookingUpPeppol}
                title={orgNumber?.trim() ? undefined : t('peppol_lookup_needs_org_number')}
              >
                {t('peppol_lookup')}
              </Button>
            )}
          </div>
          {errors.peppol_id ? (
            <p className="text-sm text-destructive">{errors.peppol_id.message}</p>
          ) : peppolLookupFailure && peppolLookupFailure.orgNumber === orgNumber ? (
            <p role="alert" className="text-xs text-destructive">
              {t('peppol_lookup_failed_title')}: {peppolLookupFailure.message}
            </p>
          ) : peppolLookup && peppolLookup.orgNumber === orgNumber && peppolLookup.fieldValue === (peppolId ?? '') ? (
            <p className={peppolLookup.reachable ? 'text-xs text-success' : 'text-xs text-muted-foreground'}>
              {peppolLookup.reachable
                ? peppolLookup.filled
                  ? t('peppol_lookup_found', { peppolId: peppolLookup.peppolId })
                  : t('peppol_lookup_found_kept', { peppolId: peppolLookup.peppolId })
                : peppolLookup.reasonCode === 'document_type_not_supported'
                  ? t('peppol_lookup_no_invoices', { peppolId: peppolLookup.peppolId })
                  : t('peppol_lookup_not_found', { peppolId: peppolLookup.peppolId })}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">{t('peppol_id_hint')}</p>
          )}
        </div>
      )}

      {/* Notes */}
      <div className="space-y-2">
        <Label htmlFor="notes" optional>{t('notes_label')}</Label>
        <Textarea
          id="notes"
          placeholder={t('notes_placeholder')}
          {...register('notes')}
        />
      </div>

      {/* Submit: the host's footer carries it when the form has an id. */}
      {!formId && (
        <FormSubmitRow
          failure={failure}
          canWrite={canWrite}
          isLoading={isLoading}
          label={t('submit_save')}
          savingLabel={t('submit_saving')}
          viewerTitle={t('viewer_disabled_tooltip')}
        />
      )}
    </form>
  )
}
