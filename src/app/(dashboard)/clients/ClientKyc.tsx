'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DialogConsequence } from '@/components/ui/dialog'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { Label } from '@/components/ui/label'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverFooter, SlideOverHeader } from '@/components/ui/slide-over'
import { Textarea } from '@/components/ui/textarea'
import { SettingsSelect } from '@/components/settings/SettingsRows'
import {
  KYC_IDENTITY_METHODS,
  KYC_RISK_LEVELS,
  KYC_TEXT_MAX_LENGTH,
  type ClientKycAnswer,
  type ClientKycView,
  type KycBeneficialOwners,
  type KycIdentityMethod,
  type KycRecord,
  type KycRiskLevel,
  type KycSummary,
} from '@/lib/clients/kyc-fields'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'
import { formatDate } from '@/lib/utils'

const CELL_BUTTON_CLASS =
  '-mx-1 flex items-center gap-2 whitespace-nowrap rounded-sm px-1 text-left transition-colors duration-150 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2'

interface KycCellProps {
  /** The record in force, null while the client has none. */
  summary: KycSummary | null
  disabled: boolean
  clientName: string
  onOpen: () => void
}

/**
 * One client in the Kundkännedom column. The day the record in force was
 * made, muted; a chip only where the client deviates: none made yet (the
 * outline chip, not yet done) or a high risk. The cell opens the drawer and
 * stops the row's click-through.
 */
export function KycCell({ summary, disabled, clientName, onOpen }: KycCellProps) {
  const t = useTranslations('clients')
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={t('kyc_open_aria', { client: clientName })}
      onClick={(e) => {
        e.stopPropagation()
        onOpen()
      }}
      // ph-no-capture: the cell is left out of session replays whole. Its
      // aria-label names the client and the chip's tone is a class, and
      // replays record attributes as they are (lib/analytics/replay-masking.ts):
      // together they would tie a named client to the byrå's risk view.
      className={`${CELL_BUTTON_CLASS} ph-no-capture`}
    >
      {summary ? (
        <>
          {summary.risk_level === 'high' && (
            <Badge variant="warning" data-ph-mask="">
              {t('kyc_risk_high')}
            </Badge>
          )}
          <span className="date-figures text-muted-foreground">{formatDate(summary.made_on)}</span>
        </>
      ) : (
        <Badge variant="outline" data-ph-mask="">
          {t('kyc_missing')}
        </Badge>
      )}
    </button>
  )
}

interface KycForm {
  risk_level: KycRiskLevel | ''
  risk_reason: string
  pep: 'yes' | 'no' | ''
  pep_note: string
  purpose: string
  identity_methods: KycIdentityMethod[]
  identity_note: string
}

const EMPTY_FORM: KycForm = {
  risk_level: '',
  risk_reason: '',
  pep: '',
  pep_note: '',
  purpose: '',
  identity_methods: [],
  identity_note: '',
}

/**
 * A new assessment starts from what the client told on its connect link: the
 * PEP answer, and BankID as the way identity was checked. The byrå still sets
 * the risk, the purpose and what it did about a yes.
 */
function prefilledForm(answer: ClientKycAnswer | null): KycForm {
  if (!answer) return EMPTY_FORM
  return { ...EMPTY_FORM, pep: answer.pep === true ? 'yes' : answer.pep === false ? 'no' : '', identity_methods: ['bankid'] }
}

/** Every question the act asks has an answer; the server holds the same rule (lib/clients/kyc.ts). */
function formComplete(form: KycForm): boolean {
  return (
    form.risk_level !== '' &&
    form.risk_reason.trim() !== '' &&
    form.pep !== '' &&
    (form.pep === 'no' || form.pep_note.trim() !== '') &&
    form.purpose.trim() !== '' &&
    form.identity_methods.length > 0 &&
    (!form.identity_methods.includes('other') || form.identity_note.trim() !== '')
  )
}

interface ClientKycDrawerProps {
  /** The client the drawer is open for, null while closed. */
  target: { companyId: string; name: string } | null
  onOpenChange: (open: boolean) => void
  /** A new record was saved: the list shows it as the one in force. Absent where none can be made. */
  onSaved?: (companyId: string, summary: KycSummary) => void
  /** The footer's sentence when the caller may not make a new record; the viewer's by default. */
  readOnlyNote?: string
}

type Load = { state: 'loading' } | { state: 'failed' } | { state: 'ready'; view: ClientKycView }

/**
 * One client's kundkännedom in a right drawer over the client list: the
 * record in force (risk, PEP answer, purpose, identity check, the company's
 * beneficial owners as it assessed them, who and when), the earlier records
 * folded under it, and a new assessment, which supersedes the one in force.
 * A client without a record opens on the form. Tidigare klienter opens it on
 * a former client, read only.
 */
export function ClientKycDrawer({ target, onOpenChange, onSaved, readOnlyNote }: ClientKycDrawerProps) {
  const t = useTranslations('clients')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [editing, setEditing] = useState(false)
  const [form, setForm] = useState<KycForm>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const companyId = target?.companyId ?? null

  const fetchView = useCallback(async (id: string) => {
    setLoad({ state: 'loading' })
    try {
      const res = await fetch(`/api/clients/${id}/kyc`)
      const body = (await res.json().catch(() => ({}))) as { data?: ClientKycView }
      if (!res.ok || !body.data) throw new Error(`kyc read ${res.status}`)
      setLoad({ state: 'ready', view: body.data })
      setForm(prefilledForm(body.data.client_answer ?? null))
      setEditing(body.data.records.length === 0 && body.data.can_write)
    } catch {
      setLoad({ state: 'failed' })
    }
  }, [])

  useEffect(() => {
    if (!companyId) return
    setForm(EMPTY_FORM)
    setSaveError(null)
    setEditing(false)
    void fetchView(companyId)
  }, [companyId, fetchView])

  async function save() {
    if (!target || !formComplete(form)) return
    setSaving(true)
    setSaveError(null)
    try {
      const res = await fetch(`/api/clients/${target.companyId}/kyc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          risk_level: form.risk_level,
          risk_reason: form.risk_reason,
          pep: form.pep === 'yes',
          pep_note: form.pep === 'yes' ? form.pep_note : null,
          purpose: form.purpose,
          identity_methods: form.identity_methods,
          identity_note: form.identity_note || null,
        }),
      })
      const body = (await res.json().catch(() => ({}))) as { data?: ClientKycView; error?: unknown }
      if (!res.ok || !body.data) {
        setSaveError(`${t('kyc_save_failed')} ${getErrorMessage(body, { locale, statusCode: res.status })}`)
        return
      }
      setLoad({ state: 'ready', view: body.data })
      setEditing(false)
      setForm(EMPTY_FORM)
      const current = body.data.records[0]
      if (current) onSaved?.(target.companyId, { created_at: current.created_at, made_on: current.made_on, risk_level: current.risk_level, pep: current.pep })
    } catch (error) {
      setSaveError(`${t('kyc_save_failed')} ${getErrorMessage(error, { locale })}`)
    } finally {
      setSaving(false)
    }
  }

  const view = load.state === 'ready' ? load.view : null
  const current = view?.records[0] ?? null

  return (
    <SlideOver open={target !== null} onOpenChange={onOpenChange}>
      <SlideOverContent aria-describedby={undefined}>
        <SlideOverHeader kicker={target?.name} title={editing ? t('kyc_new') : t('kyc_title')} />
        {/* ph-no-capture: the byrå's AML record of a named client stays out of session replays whole. */}
        <SlideOverBody className="ph-no-capture space-y-5">
          {load.state === 'loading' && (
            <LateReveal className="space-y-3">
              {[1, 2, 3, 4].map((i) => (
                <Skeleton key={i} className="h-5 w-full" />
              ))}
            </LateReveal>
          )}
          {load.state === 'failed' && companyId && <LoadError title={t('kyc_load_failed')} onRetry={() => void fetchView(companyId)} />}
          {view && !editing && !current && <EmptyState title={t('kyc_none')} description={t('kyc_read_only')} />}
          {view?.client_answer && <ClientAnswerLine answer={view.client_answer} />}
          {view && editing && <KycFormFields form={form} onChange={setForm} owners={view.beneficial_owners} disabled={saving} />}
          {view && !editing && current && (
            <>
              <KycRecordView record={current} />
              {view.records.length > 1 && (
                <section className="space-y-1 border-t-hairline pt-4">
                  <h3 className="text-[12px] font-medium leading-4 text-muted-foreground">{t('kyc_history')}</h3>
                  {view.records.slice(1).map((record) => (
                    <details key={record.id} className="group">
                      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md py-1.5 text-[13px] transition-colors duration-150 hover:bg-secondary/60 [&::-webkit-details-marker]:hidden">
                        <span className="date-figures text-foreground">{formatDate(record.made_on)}</span>
                        <span className="text-muted-foreground">{t(`kyc_risk_${record.risk_level}`)}</span>
                        <span className="truncate text-muted-foreground" data-ph-mask="">
                          {record.created_by_name ?? t('kyc_unknown_author')}
                        </span>
                      </summary>
                      <div className="pb-3 pt-2">
                        <KycRecordView record={record} />
                      </div>
                    </details>
                  ))}
                </section>
              )}
            </>
          )}
        </SlideOverBody>
        {view && (editing || current) && (
          <SlideOverFooter>
            {editing ? (
              <>
                <DialogConsequence className={saveError ? 'text-destructive' : undefined}>
                  {saveError ?? t('kyc_consequence')}
                </DialogConsequence>
                <Button
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    setSaveError(null)
                    if (current) setEditing(false)
                    else onOpenChange(false)
                  }}
                >
                  {tCommon('cancel')}
                </Button>
                <Button loading={saving} disabled={!formComplete(form)} onClick={() => void save()}>
                  {t('kyc_save')}
                </Button>
              </>
            ) : view.can_write ? (
              <Button
                onClick={() => {
                  setForm(prefilledForm(view.client_answer ?? null))
                  setEditing(true)
                }}
              >
                {t('kyc_new')}
              </Button>
            ) : (
              <DialogConsequence>{readOnlyNote ?? t('kyc_read_only')}</DialogConsequence>
            )}
          </SlideOverFooter>
        )}
      </SlideOverContent>
    </SlideOver>
  )
}

/** One label over its value, as the drawer reads a record. */
function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[12px] font-medium leading-4 text-foreground/80">{label}</div>
      <div className="whitespace-pre-line text-[13px] leading-5 text-foreground" data-ph-mask="">
        {children}
      </div>
    </div>
  )
}

/** The company's beneficial owners as the assessment holds them, or that it had none. */
/** What the client told on its connect link, above the record: input to the byrå's own assessment. */
function ClientAnswerLine({ answer }: { answer: ClientKycAnswer }) {
  const t = useTranslations('clients')
  const pep =
    answer.pep === true
      ? t('kyc_client_answer_pep_yes', { note: answer.pep_note ?? '' })
      : answer.pep === false
        ? t('kyc_client_answer_pep_no')
        : t('kyc_client_answer_pep_none')
  return (
    <p className="rounded-lg bg-secondary/50 px-3 py-2 text-[13px] text-foreground" data-ph-mask="">
      {t('kyc_client_answer', { name: answer.name, date: formatDate(answer.identified_on) })}
      {answer.signatory ? ` ${t('kyc_client_answer_signatory')}` : ''} {pep}
    </p>
  )
}

function OwnersLine({ owners, missing }: { owners: KycBeneficialOwners | null; missing: string }) {
  const t = useTranslations('clients')
  if (!owners) return <>{missing}</>
  const date = formatDate(owners.assessed_on)
  return owners.conclusion === 'owners_identified' && owners.names.length > 0 ? (
    <>{t('kyc_owners_named', { names: owners.names.join(', '), date })}</>
  ) : (
    <>{t('kyc_owners_none_found', { date })}</>
  )
}

function KycRecordView({ record }: { record: KycRecord }) {
  const t = useTranslations('clients')
  const { formatDateLong } = useFormat()
  return (
    <div className="space-y-4">
      <Fact label={t('kyc_risk')}>
        <span className="flex items-center gap-2">
          {record.risk_level === 'high' ? (
            <Badge variant="warning" data-ph-mask="">
              {t('kyc_risk_high')}
            </Badge>
          ) : (
            t(`kyc_risk_${record.risk_level}`)
          )}
        </span>
        <span className="block text-foreground/80">{record.risk_reason}</span>
      </Fact>
      <Fact label={t('kyc_pep_label')}>
        {record.pep ? t('kyc_pep_yes') : t('kyc_pep_no')}
        {record.pep_note && <span className="block text-foreground/80">{record.pep_note}</span>}
      </Fact>
      <Fact label={t('kyc_purpose')}>{record.purpose}</Fact>
      <Fact label={t('kyc_identity')}>
        {record.identity_methods.map((m) => t(`kyc_identity_${m}`)).join(', ')}
        {record.identity_note && <span className="block text-foreground/80">{record.identity_note}</span>}
      </Fact>
      <Fact label={t('kyc_owners')}>
        <OwnersLine owners={record.beneficial_owners} missing={t('kyc_owners_missing_record')} />
      </Fact>
      <Fact label={t('kyc_made_by')}>
        {t('kyc_made_by_value', { name: record.created_by_name ?? t('kyc_unknown_author'), date: formatDateLong(record.made_on) })}
      </Fact>
    </div>
  )
}

interface KycFormFieldsProps {
  form: KycForm
  onChange: (form: KycForm) => void
  /** The company's latest beneficial owner assessment, which the record will link to. */
  owners: KycBeneficialOwners | null
  disabled: boolean
}

function KycFormFields({ form, onChange, owners, disabled }: KycFormFieldsProps) {
  const t = useTranslations('clients')
  const set = <K extends keyof KycForm>(key: K, value: KycForm[K]) => onChange({ ...form, [key]: value })
  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <Label htmlFor="kyc-risk">{t('kyc_risk')}</Label>
        <SettingsSelect
          id="kyc-risk"
          value={form.risk_level}
          disabled={disabled}
          onChange={(e) => set('risk_level', e.target.value as KycForm['risk_level'])}
        >
          <option value="">{t('kyc_choose')}</option>
          {KYC_RISK_LEVELS.map((level) => (
            <option key={level} value={level}>
              {t(`kyc_risk_${level}`)}
            </option>
          ))}
        </SettingsSelect>
      </div>
      <div className="space-y-1">
        <Label htmlFor="kyc-risk-reason">{t('kyc_risk_reason')}</Label>
        <Textarea
          id="kyc-risk-reason"
          value={form.risk_reason}
          disabled={disabled}
          maxLength={KYC_TEXT_MAX_LENGTH}
          rows={3}
          placeholder={t('kyc_risk_reason_placeholder')}
          onChange={(e) => set('risk_reason', e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="kyc-pep">{t('kyc_pep')}</Label>
        <SettingsSelect id="kyc-pep" value={form.pep} disabled={disabled} onChange={(e) => set('pep', e.target.value as KycForm['pep'])}>
          <option value="">{t('kyc_choose')}</option>
          <option value="no">{t('kyc_pep_no')}</option>
          <option value="yes">{t('kyc_pep_yes')}</option>
        </SettingsSelect>
      </div>
      {form.pep === 'yes' && (
        <div className="space-y-1">
          <Label htmlFor="kyc-pep-note">{t('kyc_pep_note')}</Label>
          <Textarea
            id="kyc-pep-note"
            value={form.pep_note}
            disabled={disabled}
            maxLength={KYC_TEXT_MAX_LENGTH}
            rows={3}
            placeholder={t('kyc_pep_note_placeholder')}
            onChange={(e) => set('pep_note', e.target.value)}
          />
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor="kyc-purpose">{t('kyc_purpose')}</Label>
        <Textarea
          id="kyc-purpose"
          value={form.purpose}
          disabled={disabled}
          maxLength={KYC_TEXT_MAX_LENGTH}
          rows={3}
          placeholder={t('kyc_purpose_placeholder')}
          onChange={(e) => set('purpose', e.target.value)}
        />
      </div>
      <fieldset className="space-y-2">
        <legend className="pb-1 text-[12px] font-medium leading-4 text-foreground/80">{t('kyc_identity')}</legend>
        {KYC_IDENTITY_METHODS.map((method) => (
          <label key={method} className="flex items-center gap-2 text-[13px]">
            <Checkbox
              checked={form.identity_methods.includes(method)}
              disabled={disabled}
              onCheckedChange={(checked) =>
                set(
                  'identity_methods',
                  checked === true ? [...form.identity_methods, method] : form.identity_methods.filter((m) => m !== method),
                )
              }
            />
            <span>{t(`kyc_identity_${method}`)}</span>
          </label>
        ))}
      </fieldset>
      <div className="space-y-1">
        <Label htmlFor="kyc-identity-note" optional={!form.identity_methods.includes('other')}>
          {t('kyc_identity_note')}
        </Label>
        <Textarea
          id="kyc-identity-note"
          value={form.identity_note}
          disabled={disabled}
          maxLength={KYC_TEXT_MAX_LENGTH}
          rows={2}
          placeholder={t('kyc_identity_note_placeholder')}
          onChange={(e) => set('identity_note', e.target.value)}
        />
      </div>
      <Fact label={t('kyc_owners')}>
        <OwnersLine owners={owners} missing={t('kyc_owners_missing')} />
      </Fact>
    </div>
  )
}
