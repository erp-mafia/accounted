'use client'

import { useId, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { CheckIcon, Square2StackIcon } from '@/components/icons'
import { pinCompany, startInAi } from '@/components/skills/run'
import { trackInstructions } from '@/components/skills/track'
import { Button } from '@/components/ui/button'
import { Dialog, DialogConsequence, DialogContent, DialogDescription, DialogFailure, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { copyToClipboard } from '@/lib/browser/copy-to-clipboard'
import { HEM_PAGE_EXAMPLES, HEM_PAGE_SKILL, HEM_PAGE_WISH_MAX, type HemPageExample } from '@/lib/hem/page-examples'
import { HEM_PAGE_TITLE_MAX, hemPageUrl, type HemPage } from '@/lib/hem/pages'
import { AI_CLIENTS, aiChatLink, openAiConnector } from '@/lib/onboarding/ai-clients'
import { useAiConnect } from './AgentConnectMenu'
import { AiClientLogo } from './AiClientLogo'

const CLAUDE = AI_CLIENTS.find((client) => client.id === 'claude')!

const BAR = 'fill-foreground/15'
/** What each example looks like, drawn small: shapes only, no figures. */
const PICTURES: Record<HemPageExample, ReactNode> = {
  company: (
    <>
      {[0, 66, 132].map((x) => <rect key={x} x={x} y={0} width={58} height={26} rx={3} className={BAR} />)}
      <path d="M0 74C30 70 50 58 80 60S130 44 190 36" className="stroke-strong" strokeWidth={2} fill="none" />
    </>
  ),
  cash: (
    <>
      {[56, 53, 49, 46, 42, 39, 36, 32, 38, 43, 49, 55].map((height, i) => (
        <rect key={i} x={i * 16} y={76 - height} width={10} height={height} rx={2} className={i === 7 ? 'fill-warning' : BAR} />
      ))}
    </>
  ),
  customers: (
    <>
      {[150, 118, 84, 60, 32].map((width, i) => <rect key={width} x={0} y={i * 16} width={width} height={9} rx={2} className={i === 1 ? 'fill-warning' : BAR} />)}
    </>
  ),
  holding: (
    <>
      <rect x={70} y={0} width={50} height={20} rx={3} className="fill-strong" />
      <path d="M95 20v14M25 48V34h140v14M95 34v14" className="stroke-foreground/40" strokeWidth={1.5} fill="none" />
      {[0, 70, 140].map((x) => <rect key={x} x={x} y={48} width={50} height={22} rx={3} className={BAR} />)}
    </>
  ),
}

/** The four examples as pictures to choose between. */
function Examples({ picked, onPick }: { picked: HemPageExample | null; onPick: (id: HemPageExample) => void }) {
  const t = useTranslations('hem_overview')
  const name = useId()
  return (
    <fieldset className="grid gap-3 sm:grid-cols-2">
      <legend className="sr-only">{t('examples')}</legend>
      {HEM_PAGE_EXAMPLES.map((id) => (
        <label
          key={id}
          className="flex cursor-pointer flex-col gap-3 rounded-lg bg-control p-4 shadow-raised transition-shadow duration-150 hover:shadow-raised-hover has-[:checked]:ring-2 has-[:checked]:ring-strong has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/70"
        >
          <input type="radio" name={name} value={id} checked={picked === id} onChange={() => onPick(id)} className="sr-only" />
          <svg viewBox="0 0 190 78" className="h-[78px] w-full max-w-[190px]" aria-hidden>{PICTURES[id]}</svg>
          <span>
            <span className="block text-[13px] font-medium text-strong">{t(`example_${id}`)}</span>
            <span className="block text-xs text-muted-foreground">{t(`example_${id}_what`)}</span>
          </span>
        </label>
      ))}
    </fieldset>
  )
}

/** What was handed to Claude: typed into the chat that opened, or copied for the person to paste. */
type Sent = { how: 'typed' | 'paste'; text: string; copied: boolean }

/**
 * A page of one's own: an example or a description, built by the person's own
 * Claude from Accounted's figures, and its link kept on Hem (lib/hem/pages.ts).
 * The request goes the way every hand-off to an AI does (components/skills/
 * run.ts): Accounted's own text is typed into the chat where Claude starts in
 * this company; the person's own words, and any request that has to name the
 * company, are copied and never put in a link.
 */
export function HemPageDialog({ start, claude, company, onAdd, onHandedOff, onClose }: {
  /** Choose what to build, or link a page that is already built. */
  start: 'pick' | 'link'
  claude: 'here' | 'elsewhere' | 'none'
  company: { id: string; name: string } | null
  onAdd: (page: HemPage) => void
  /** Another tab has been opened: Hem reads itself again when the person is back. */
  onHandedOff: () => void
  onClose: () => void
}) {
  const t = useTranslations('hem_overview')
  const tDashboard = useTranslations('dashboard')
  const tSkills = useTranslations('skills_registry')
  const tCommon = useTranslations('common')
  const { connect, dialog: connectDialog } = useAiConnect()
  const [step, setStep] = useState(start)
  const [picked, setPicked] = useState<HemPageExample | null>('company')
  const [wish, setWish] = useState('')
  const [sent, setSent] = useState<Sent | null>(null)
  const [link, setLink] = useState('')
  const [title, setTitle] = useState('')
  const [refused, setRefused] = useState(false)
  const wishId = useId()
  const linkId = useId()
  const titleId = useId()

  const what = picked ? t(`example_${picked}_request`) : wish.trim() ? t('wish_request', { wish: wish.trim() }) : null

  async function copy(text: string) {
    // Shown before the browser has answered: it may first ask whether the page may copy.
    setSent({ how: 'paste', text, copied: false })
    if ((await copyToClipboard(text)) === 'copied') setSent({ how: 'paste', text, copied: true })
  }

  function build() {
    if (!what) return
    const request = t('request', { what })
    const prompt = company
      ? pinCompany(request, tDashboard('first_thing_prompt_company', { company: company.name, companyId: company.id }))
      : { bare: request, pinned: request }
    trackInstructions('instructions_start_clicked', { item: HEM_PAGE_SKILL, kind: 'analysis', client: 'claude', target: 'web', surface: 'hem', example: picked ?? 'own' })
    if (picked && claude === 'here') {
      setSent({ how: 'typed', text: prompt.pinned, copied: false })
      // Called straight from the click, so the new tab opens inside the gesture and is not blocked.
      void startInAi('claude', 'web', prompt, true).then((outcome) => {
        if (outcome === 'prefilled_copied') setSent({ how: 'typed', text: prompt.pinned, copied: true })
      })
    } else {
      void copy(prompt.pinned)
    }
    setTitle(picked ? t(`example_${picked}`) : wish.trim().slice(0, HEM_PAGE_TITLE_MAX))
    setStep('link')
    onHandedOff()
  }

  function add() {
    const url = hemPageUrl(link)
    if (!url) {
      setRefused(true)
      return
    }
    onAdd({ url, title: title.trim() || t('page_untitled') })
    onClose()
  }

  return (
    <>
      {connectDialog}
      <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
        {step === 'pick' ? (
          <DialogContent key="pick" size="wide">
            <DialogHeader>
              <DialogTitle>{t('build')}</DialogTitle>
              <DialogDescription className="sr-only">{t('build_description')}</DialogDescription>
            </DialogHeader>
            <Examples picked={picked} onPick={setPicked} />
            <div className="space-y-1.5">
              <Label htmlFor={wishId}>{t('wish')}</Label>
              <Input
                id={wishId}
                value={wish}
                maxLength={HEM_PAGE_WISH_MAX}
                placeholder={t('wish_example')}
                onChange={(e) => {
                  setWish(e.target.value)
                  setPicked(e.target.value.trim() ? null : 'company')
                }}
              />
            </div>
            <DialogFooter>
              <DialogConsequence>{t('build_consequence')}</DialogConsequence>
              <Button variant="ghost" onClick={onClose}>{tCommon('cancel')}</Button>
              {claude === 'none' ? (
                <Button
                  onClick={() => {
                    onHandedOff()
                    connect('claude')
                  }}
                >
                  <AiClientLogo client={CLAUDE} onFilled className="h-4 w-4" />
                  {t('build_connect')}
                </Button>
              ) : (
                <Button onClick={build} disabled={!what}>
                  <AiClientLogo client={CLAUDE} onFilled className="h-4 w-4" />
                  {t('build_start')}
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        ) : (
          <DialogContent key="link" size="form">
            <DialogHeader>
              <DialogTitle>{t(sent ? 'link_title_sent' : 'page_link')}</DialogTitle>
              <DialogDescription>
                {t(!sent ? 'link_how' : sent.how === 'typed' ? 'link_how_typed' : sent.copied ? 'link_how_copied' : 'link_how_uncopied')}
              </DialogDescription>
            </DialogHeader>
            {/* Claude opened without the text: it is on the clipboard, or it can be copied again here. */}
            {sent?.how === 'typed' && (
              <p className="flex flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground">
                {sent.copied && tSkills('prefilled_backup')}
                <button type="button" className="text-foreground underline underline-offset-[3px]" onClick={() => void copy(sent.text)}>{t('copy_text')}</button>
              </p>
            )}
            {sent?.how === 'paste' && (
              <div className="border-b-hairline border-t-hairline py-3">
                <p className="select-all text-[13px] text-foreground [overflow-wrap:anywhere]" data-ph-mask="">{sent.text}</p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button variant="outline" onClick={() => openAiConnector(aiChatLink('claude'))}>
                    <AiClientLogo client={CLAUDE} className="h-4 w-4" />
                    {t('open_claude')}
                  </Button>
                  <Button variant="ghost" onClick={() => void copy(sent.text)}>
                    {sent.copied ? <CheckIcon className="h-4 w-4" aria-hidden /> : <Square2StackIcon className="h-4 w-4" aria-hidden />}
                    {t(sent.copied ? 'copied' : 'copy')}
                  </Button>
                </div>
              </div>
            )}
            <form
              id={`${linkId}-form`}
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault()
                add()
              }}
            >
              <div className="space-y-1.5">
                <Label htmlFor={linkId}>{t('link_label')}</Label>
                <Input
                  id={linkId}
                  inputMode="url"
                  autoComplete="off"
                  value={link}
                  placeholder="https://claude.ai/artifact/…"
                  aria-invalid={refused || undefined}
                  onChange={(e) => {
                    setLink(e.target.value)
                    setRefused(false)
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={titleId}>{t('name_label')}</Label>
                <Input id={titleId} value={title} maxLength={HEM_PAGE_TITLE_MAX} onChange={(e) => setTitle(e.target.value)} />
              </div>
            </form>
            <DialogFooter>
              {refused && <DialogFailure>{t('link_refused')}</DialogFailure>}
              <Button variant="ghost" onClick={onClose}>{sent ? t('link_later') : tCommon('cancel')}</Button>
              <Button type="submit" form={`${linkId}-form`} disabled={!link.trim()}>{t('link_add')}</Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  )
}
