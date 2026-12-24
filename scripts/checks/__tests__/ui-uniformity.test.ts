/**
 * Proof that the ui-uniformity guard flags each drifted design-system pattern
 * and leaves the sanctioned vocabulary alone. Fixtures are inline source
 * strings run through findInSource; one filesystem case covers the walker.
 */
import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { classifyToken, findInMessages, findInSource, findUiUniformityFindings } from '../ui-uniformity.mjs'

const rules = (src: string, file = 'components/x/Thing.tsx') =>
  findInSource(file, src).map((f: { rule: string }) => f.rule)

describe('see-through-sticky', () => {
  it.each([
    '<div className="sticky top-0 bg-muted" />',
    "<td className={cn('sticky right-0', ok ? 'bg-background' : 'bg-destructive/5')} />",
    "<td className={cn('sticky right-0 bg-background', 'group-hover:bg-muted/50')} />",
  ])('flags %s', (src) => {
    expect(rules(`const x = ${src}`)).toContain('see-through-sticky')
  })

  it.each([
    '<div className="sticky top-0 bg-background" />',
    '<div className="sticky top-0 bg-background/95 backdrop-blur" />',
    '<div className="sticky top-0 bg-popover bg-linear-to-b from-muted to-muted" />',
    '<div className="bg-muted" />',
  ])('leaves %s alone', (src) => {
    expect(rules(`const x = ${src}`)).not.toContain('see-through-sticky')
  })
})

describe('failure-above-footer', () => {
  it.each([
    '<div>{error && <p className="text-sm text-destructive">{error}</p>}<DialogFooter><Button /></DialogFooter></div>',
    '<div>\n  {error && (\n    <p role="alert" className="text-xs text-destructive">\n      {error}\n    </p>\n  )}\n  <DialogFooter />\n</div>',
    // The last thing in the block right before the footer.
    '<div><div className="space-y-4"><Input />{submitError && <p className="text-[13px] text-destructive">{submitError}</p>}</div><DialogFooter /></div>',
    '<div><div>{(error ?? blocked) && <p className="text-sm text-destructive">{error ?? blocked}</p>}</div><DialogFooter /></div>',
    '<div><div>{error && <div className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive">{error}</div>}</div><DialogFooter /></div>',
  ])('flags %s', (src) => {
    expect(rules(`const x = ${src}`)).toContain('failure-above-footer')
  })

  it.each([
    // In the footer, as DialogFailure: the house way.
    '<div><DialogFooter>{error && <DialogFailure>{error}</DialogFailure>}<Button /></DialogFooter></div>',
    // A fixed validation sentence in the body says why the primary is not offered.
    '<div>{bad && <p className="text-sm text-destructive">Minst två rader.</p>}<DialogFooter /></div>',
    // Not right before a footer.
    '<div>{error && <p className="text-sm text-destructive">{error}</p>}<Input /><DialogFooter /></div>',
    // A field's own validation sentence, from the catalogue.
    '<div><div><Input />{late && <p className="text-xs text-destructive">{t(\'date_after_today\')}</p>}</div><DialogFooter /></div>',
  ])('leaves %s alone', (src) => {
    expect(rules(`const x = ${src}`)).not.toContain('failure-above-footer')
  })
})

describe('classifyToken', () => {
  it.each([
    ['duration-200', 'off-token-duration'],
    ['md:duration-500', 'off-token-duration'],
    ['duration-[250ms]', 'off-token-duration'],
    ['ease-[cubic-bezier(0.32,0.72,0,1)]', 'literal-easing'],
    ['transition-all', 'transition-all'],
    ['shadow-lg', 'tailwind-shadow'],
    ['data-[state=active]:shadow-sm', 'tailwind-shadow'],
    ['border-border/60', 'faded-border'],
    ['border-b-border/40', 'faded-border'],
    ['hover:bg-muted/50', 'hover-tint'],
    ['hover:bg-secondary', 'hover-tint'],
    ['bg-slate-50', 'raw-palette'],
    ['group-[.destructive]:text-red-300', 'raw-palette'],
    ['bg-[#0f172a]', 'raw-palette'],
    ['focus:ring-2', 'focus-not-visible'],
    ['text-[10px]', 'off-scale-text'],
    ['[&_th]:text-[10.5px]', 'off-scale-text'],
    ['animate-bounce', 'decorative-animation'],
    ['animate-scale-in', 'decorative-animation'],
    ['text-[12.5px]', 'off-scale-text'],
  ])('%s -> %s', (token, rule) => {
    expect(classifyToken(token, 'components/x/Thing.tsx')).toBe(rule)
  })

  it.each([
    'duration-100',
    'active:duration-100',
    'duration-150',
    'duration-300',
    'data-[state=closed]:duration-150',
    'ease-drawer',
    'ease-emphasized',
    'transition-colors',
    'shadow-[var(--shadow-md)]',
    'border-border',
    'hover:bg-secondary/35',
    'hover:bg-secondary/60',
    'bg-black/50',
    'text-destructive',
    'focus-visible:ring-2',
    'focus:ring-0',
    'text-[11px]',
    'text-[12px]',
    'text-[13px]',
    'text-[15px]',
    'text-[20px]',
    'shadow-raised',
    'shadow-float',
    'rounded-full',
    'text-xs',
    'animate-spin',
    'animate-typing-dot',
  ])('allows %s', (token) => {
    expect(classifyToken(token, 'components/x/Thing.tsx')).toBeNull()
  })

  it('lets the button primitive keep its own hover states', () => {
    expect(classifyToken('hover:bg-secondary', 'components/ui/button.tsx')).toBeNull()
  })
})

describe('findInSource', () => {
  it('flags a height override on a Button, including through cn()', () => {
    expect(rules(`const a = <Button className="h-9 px-2">x</Button>`)).toEqual(['button-height-override'])
    expect(rules(`const a = <Button className={cn('min-h-11', busy && 'w-full')}>x</Button>`)).toEqual([
      'button-height-override',
    ])
  })

  it('allows h-auto and width classes on a Button, and heights on other elements', () => {
    expect(rules(`const a = <Button variant="link" className="h-auto w-full">x</Button>`)).toEqual([])
    expect(rules(`const a = <div className="h-7">x</div>`)).toEqual([])
  })

  it('flags a SpinnerIcon rendered inside a Button', () => {
    expect(
      rules(`const a = <Button disabled={busy}>{busy && <SpinnerIcon className="mr-2 h-4 w-4 animate-spin" />}Spara</Button>`),
    ).toEqual(['button-spinner'])
    expect(rules(`const a = <Button loading={busy}>Spara</Button>`)).toEqual([])
    expect(rules(`const a = <div>{busy && <SpinnerIcon className="h-4 w-4 animate-spin" />}</div>`)).toEqual([])
  })

  it('flags an icon inside a <p>, however deep or however it is named', () => {
    expect(rules(`const a = <p className="flex gap-2"><ExclamationCircleIcon className="h-4 w-4" />Fel</p>`)).toEqual([
      'icon-in-paragraph',
    ])
    expect(rules(`const a = <p><span>{ok && <Icon className="h-4 w-4" />}</span>Klart</p>`)).toEqual(['icon-in-paragraph'])
    expect(rules(`const a = <p><item.icon className="h-4 w-4" /></p>`)).toEqual(['icon-in-paragraph'])
    expect(rules(`const a = <div className="flex gap-2"><ExclamationCircleIcon className="h-4 w-4" />Fel</div>`)).toEqual([])
    expect(rules(`const a = <p>Bara text, <strong>ingen</strong> ikon.</p>`)).toEqual([])
  })

  it('flags labels set in tracked capitals, not an input that uppercases its value', () => {
    expect(rules(`const a = <h2 className="text-xs uppercase tracking-wider">Kund</h2>`)).toEqual(['small-caps-label'])
    expect(rules(`const a = <span className="text-[11px] uppercase">Ny</span>`)).toEqual(['eleven-px-off-tile', 'small-caps-label'])
    expect(rules(`const a = <input className="uppercase" />`)).toEqual([])
  })

  it('flags a pill on a Button: buttons are 6px rectangles', () => {
    expect(rules(`const a = <Button className="rounded-full">x</Button>`)).toEqual(['pill-button'])
    expect(rules(`const a = <span className="h-2 w-2 rounded-full bg-success" />`)).toEqual([])
  })

  it('flags a button that is not toolbar-sized beside a picker, and accepts toolbar / icon-toolbar', () => {
    expect(rules(`const a = <div><FyPicker /><Button variant="outline">Anpassa</Button></div>`)).toEqual([
      'toolbar-button-size',
    ])
    expect(rules(`const a = <div>{open && <ToolbarSearch />}<Button size="toolbar">Ny</Button><Button size="icon-toolbar" /></div>`)).toEqual([])
    expect(rules(`const a = <div><Input /><Button>Spara</Button></div>`)).toEqual([])
  })

  it('flags top-bar buttons in a PageHeader action or a hand-rolled .page-header', () => {
    expect(rules(`const a = <PageHeader title="x" action={<><Button>Ny</Button><Button size="toolbar">Export</Button></>} />`)).toEqual([
      'toolbar-button-size',
    ])
    expect(rules(`const a = <div className="page-header flex"><h1 /><Button size="icon" /></div>`)).toEqual([
      'toolbar-button-size',
    ])
  })

  it('does not count buttons inside an overlay opened from the top bar', () => {
    expect(
      rules(`const a = <div className="page-header"><Button size="toolbar">Öppna</Button><Dialog><DialogContent><Button>Spara</Button></DialogContent></Dialog></div>`),
    ).toEqual([])
  })

  it('flags native browser dialogs', () => {
    expect(rules(`if (!window.confirm('Säker?')) return`)).toEqual(['native-dialog'])
    expect(rules(`alert('x')`)).toEqual(['native-dialog'])
    expect(rules(`const ok = await confirm({ title: 'x' })`)).toEqual([])
  })

  it("flags the browser's confirm() and prompt() called bare", () => {
    expect(rules(`if (!confirm('Ta bort?')) return`)).toEqual(['native-dialog'])
    expect(rules(`if (!confirm(t('remove_confirm'))) return`)).toEqual(['native-dialog'])
    expect(rules('const name = prompt(`Namn?`)')).toEqual(['native-dialog'])
  })

  it("leaves a confirm the file declares itself alone", () => {
    expect(rules(`const { confirm } = useDestructiveConfirm()\nreturn confirm(warning)`)).toEqual([])
    expect(rules(`function confirm(text: string) { return text }\nconfirm('x')`)).toEqual([])
    expect(rules(`import { confirm } from './ask'\nconfirm('x')`)).toEqual([])
    expect(rules(`const run = (confirm: (m: string) => boolean) => confirm('x')`)).toEqual([])
  })

  it('leaves the old inbox until its open pull requests have landed', () => {
    expect(rules(`if (!confirm('Ta bort?')) return`, 'components/extensions/general/InvoiceInboxWorkspace.tsx')).toEqual([])
  })

  it('flags a divider drawn at 1px, not the hairlines or a line with its own colour', () => {
    expect(rules(`const r = <tr className="border-b font-medium" />`)).toEqual(['full-divider'])
    expect(rules(`const f = <div className="sticky bottom-0 border-t border-border" />`)).toEqual(['full-divider'])
    expect(rules(`const a = <aside className="xl:border-r" />`)).toEqual(['full-divider'])
    expect(rules(`const t = <tr className="border-t-2 font-medium" />`)).toEqual(['full-divider'])
    expect(rules(`const l = <ul className="divide-y divide-border" />`)).toEqual(['full-divider'])
    expect(rules(`const ok = <tr className="border-b-hairline last:border-0" />`)).toEqual([])
    expect(rules(`const ok = <tr className="border-t-total font-medium" />`)).toEqual([])
    expect(rules(`const ok = <ul className="divide-y-hairline" />`)).toEqual([])
    expect(rules(`const ok = <ul className="divide-y divide-destructive/20" />`)).toEqual([])
    expect(rules(`const ok = <div className="border-t border-destructive pt-2" />`)).toEqual([])
    expect(rules(`const ok = <span className="border-l border-primary-foreground/20" />`)).toEqual([])
    expect(rules(`const ok = <div className="border-t border-dashed border-border" />`)).toEqual([])
    expect(rules(`const ok = <div className="rounded-lg border border-border" />`)).toEqual([])
  })

  it('flags an outline dismiss button, not a ghost one or another outline action', () => {
    expect(rules(`const b = <Button variant="outline" onClick={close}>{t('cancel')}</Button>`)).toEqual(['cancel-not-ghost'])
    expect(rules(`const b = <Button variant="outline" onClick={close}>\n  Avbryt\n</Button>`)).toEqual(['cancel-not-ghost'])
    expect(rules(`const b = <Button variant="ghost" onClick={close}>{tCommon('cancel')}</Button>`)).toEqual([])
    expect(rules(`const b = <Button variant="outline" onClick={back}>{t('back')}</Button>`)).toEqual([])
    expect(rules(`const b = <Button variant="outline" onClick={no}>{t('dialog_duplicate_cancel')}</Button>`)).toEqual(['cancel-not-ghost'])
    expect(rules(`const b = <Button variant="outline" onClick={no}>{cancelLabel ?? t('cancel')}</Button>`)).toEqual(['cancel-not-ghost'])
    expect(rules(`const b = <Button variant="outline" onClick={no}>{done ? t('close') : t('cancel')}</Button>`)).toEqual(['cancel-not-ghost'])
    expect(rules(`const b = <Button variant="outline" onClick={end}>{t('cancel_subscription')}</Button>`)).toEqual([])
    // A dismiss made the primary on purpose (the safe choice) is not an outline button.
    expect(rules(`const b = <Button onClick={no}>{t('dialog_duplicate_cancel')}</Button>`)).toEqual([])
  })

  it('flags a long date without the UI locale in a client component', () => {
    const head = `'use client'\nimport { formatDateLong } from '@/lib/utils'\n`
    expect(rules(head + `const a = formatDateLong(row.created_at)`)).toEqual(['long-date-without-locale'])
    expect(rules(head + `const a = formatDateLong(row.created_at, locale)`)).toEqual([])
    expect(rules(`'use client'\nimport { useFormat } from '@/lib/hooks/use-format'\nconst { formatDateLong } = useFormat()\nconst a = formatDateLong(x)`)).toEqual([])
    expect(rules(`import { formatDateLong } from '@/lib/utils'\nconst a = formatDateLong(x)`)).toEqual([])
    // The hook's formatDateLong shadows the import inside the component.
    expect(rules(head + `function C() {\n  const { formatDateLong } = useFormat()\n  return formatDateLong(x)\n}`)).toEqual([])
  })

  it('flags a tracked 12px label, not tracked code or a large field', () => {
    expect(rules(`const h = <thead className="[&_th]:font-medium [&_th]:text-xs [&_th]:tracking-wider" />`)).toEqual(['tracked-label'])
    expect(rules(`const l = <span className="text-xs tracking-wide text-muted-foreground" />`)).toEqual(['tracked-label'])
    expect(rules(`const c = <code className="font-mono text-base tracking-wider" />`)).toEqual([])
    expect(rules(`const i = <Input className="tracking-widest" />`)).toEqual([])
  })

  it('flags a 12 or 14px icon in a button, not a 16px one or a chevron caret', () => {
    expect(rules(`const b = <Button><PlusIcon className="h-3.5 w-3.5" />{t('add')}</Button>`)).toEqual(['button-icon-size'])
    expect(rules(`const b = <Button size="icon"><XMarkIcon className="h-3 w-3" /></Button>`)).toEqual(['button-icon-size'])
    expect(rules(`const b = <Button><PlusIcon className="h-4 w-4" />{t('add')}</Button>`)).toEqual([])
    expect(rules(`const b = <Button>{t('more')}<ChevronDownIcon className="h-3.5 w-3.5" /></Button>`)).toEqual([])
  })

  it('flags a link underlined at another offset than 3px', () => {
    expect(rules(`const a = <a className="underline underline-offset-2" />`)).toEqual(['underline-offset'])
    expect(rules(`const a = <a className="hover:underline hover:underline-offset-4" />`)).toEqual(['underline-offset'])
    expect(rules(`const a = <a className="underline underline-offset-[3px]" />`)).toEqual([])
    expect(rules(`const a = <abbr className="decoration-dotted underline underline-offset-4" />`)).toEqual([])
  })

  it('flags a native field that draws its own field, not one composing FIELD_CLASS or a file input', () => {
    expect(rules(`const s = <select className="h-9 rounded-lg px-3 text-sm bg-control shadow-raised" />`)).toEqual(['hand-rolled-field'])
    expect(rules(`const i = <input className="w-full rounded-lg border border-border px-2" />`)).toEqual(['hand-rolled-field'])
    expect(rules(`const s = <select className={cn(FIELD_CLASS, FIELD_LINE_CLASS, 'w-auto')} />`)).toEqual([])
    expect(rules(`const f = <input type="file" className="rounded-sm border border-border" />`)).toEqual([])
  })

  it('flags " kr" typed after formatAmount, not formatCurrency or a bare row amount', () => {
    expect(rules('const p = <p>{formatAmount(total)} kr</p>')).toEqual(['hand-appended-kr'])
    expect(rules('const s = `${formatAmount(sum)} kr att betala`')).toEqual(['hand-appended-kr'])
    expect(rules('const p = <p>{formatCurrency(total)}</p>')).toEqual([])
    expect(rules('const td = <td>{formatAmount(row.amount)}</td>')).toEqual([])
    expect(rules('const s = `${formatAmount(sum)} SEK`')).toEqual([])
    expect(rules('const p = <p>{formatWholeKr(total)} kr,</p>')).toEqual(['hand-appended-kr'])
    expect(rules('const p = <p>{formatWholeKr(total)}</p>')).toEqual([])
  })

  it('flags a screen that builds its own currency format', () => {
    expect(rules("const s = <p>{new Intl.NumberFormat('sv-SE', { style: 'currency', currency: c }).format(n)}</p>")).toEqual(['own-currency-format'])
    expect(rules("const s = <p>{new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 1 }).format(n)}</p>")).toEqual([])
    expect(rules("const s = new Intl.NumberFormat('en', { style: 'currency', currency: c })", 'extensions/x/lib/money.ts')).toEqual([])
  })

  it('flags an amount format that leaves the third decimal open', () => {
    expect(rules("const p = <p>{total.toLocaleString('sv-SE', { minimumFractionDigits: 2 })}</p>")).toEqual(['own-amount-format'])
    expect(rules("const p = <p>{rate.toLocaleString('sv-SE', { minimumFractionDigits: 4 })}</p>")).toEqual([])
    expect(rules("const p = <p>{v.toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>")).toEqual([])
    expect(rules("const p = <p>{count.toLocaleString('sv-SE')}</p>")).toEqual([])
    expect(rules("const s = total.toLocaleString('sv-SE', { minimumFractionDigits: 2 })", 'lib/x/pdf.ts')).toEqual([])
  })

  it('flags a file size built with toFixed and a typed unit, not formatFileSize or other decimals', () => {
    expect(rules('const s = `${(bytes / 1024).toFixed(1)} KB`')).toEqual(['hand-rolled-file-size'])
    expect(rules('const s = `${mb.toFixed(1)} MB`')).toEqual(['hand-rolled-file-size'])
    expect(rules('const p = <p>{(file.size / 1024).toFixed(1)} kB</p>')).toEqual(['hand-rolled-file-size'])
    expect(rules('const p = <p>{formatFileSize(file.size)}</p>')).toEqual([])
    expect(rules('const s = `${rate.toFixed(4)} SEK`')).toEqual([])
    expect(rules('const s = `${x.toFixed(2)}px`')).toEqual([])
  })

  it('flags a native checkbox, and a radio without the ink 16px look', () => {
    expect(rules(`const c = <input type="checkbox" checked={x} />`)).toEqual(['native-checkbox'])
    expect(rules(`const r = <input type="radio" className="mt-1" />`)).toEqual(['radio-look'])
    expect(rules(`const r = <input type="radio" className="mt-1 h-4 w-4 shrink-0 accent-foreground" />`)).toEqual([])
    expect(rules(`const r = <input type="radio" className="sr-only" />`)).toEqual([])
  })

  it('flags an icon drawn at 24px or more outside the named exceptions', () => {
    expect(rules(`const i = <CheckCircleIcon className="mx-auto h-12 w-12 text-success" />`)).toEqual(['state-icon-size'])
    expect(rules(`const i = <SpinnerIcon className="h-8 w-8 animate-spin" />`)).toEqual(['state-icon-size'])
    expect(rules(`const i = <CheckCircleIcon className="h-5 w-5 text-success" />`)).toEqual([])
    expect(rules(`const i = <CheckCircleIcon className="h-7 w-7 text-success" />`, 'components/bookkeeping/year-end/ResultStep.tsx')).toEqual([])
  })

  it('flags a padded box on the muted fill, not a code block or a chip', () => {
    expect(rules(`const b = <div className="p-4 bg-muted/50 rounded-lg" />`)).toEqual(['filled-box'])
    expect(rules(`const c = <pre className="rounded-lg bg-muted p-4 font-mono text-xs" />`)).toEqual([])
    expect(rules(`const c = <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs" />`)).toEqual([])
  })

  it('flags 11px text off a count or key tile', () => {
    expect(rules(`const l = <span className="block text-[11px] text-muted-foreground" />`)).toEqual(['eleven-px-off-tile'])
    expect(rules(`const t = <span className="flex h-5 w-5 items-center rounded-md text-[11px]" />`)).toEqual([])
    expect(rules(`const p = <table className="text-sm print:text-[11px]" />`)).toEqual([])
  })

  it('flags a text size on a dialog title', () => {
    expect(rules(`const t = <DialogTitle className="text-xl">Hej</DialogTitle>`)).toEqual(['dialog-title-size'])
    expect(rules(`const t = <DialogTitle className="truncate pr-6">Hej</DialogTitle>`)).toEqual([])
    expect(rules(`const t = <DialogTitle className="text-xl">Hej</DialogTitle>`, 'components/signing/SigningPage.tsx')).toEqual([])
  })

  it('flags a width class on a dialog: it takes one of the four sizes', () => {
    expect(rules(`const d = <DialogContent className="max-w-lg">x</DialogContent>`)).toEqual(['dialog-width-class'])
    expect(rules(`const d = <DialogContent className="focus-visible:outline-none sm:max-w-lg">x</DialogContent>`)).toEqual(['dialog-width-class'])
    expect(rules(`const d = <DialogContent className={single ? 'max-w-4xl' : 'max-w-2xl'}>x</DialogContent>`)).toEqual(['dialog-width-class'])
    expect(rules(`const d = <DialogContent size="wide" className="outline-none sm:min-w-[460px]">x</DialogContent>`)).toEqual([])
    expect(rules(`const d = <DialogContent size="document" className="lg:max-w-6xl">x</DialogContent>`, 'components/bookkeeping/NewJournalEntryDialog.tsx')).toEqual([])
  })

  it('flags a 1px frame drawn with border-y around a hairline list', () => {
    expect(rules(`const l = <ul className="divide-y-hairline border-y border-border" />`)).toEqual(['full-divider'])
    expect(rules(`const l = <ul className="divide-y-hairline border-y-hairline" />`)).toEqual([])
  })

  it('reads class strings, not comments or import paths', () => {
    expect(rules(`// the old list used shadow-lg and duration-200\nimport x from './shadow-lg'`)).toEqual([])
  })

  it('reads template literal class lists', () => {
    expect(rules('const c = `flex ${open ? "rotate-90" : ""} transition-all`')).toEqual(['transition-all'])
  })

  it('flags a date formatted by hand, not the house helpers or numbers', () => {
    expect(rules(`const s = new Date(iso).toLocaleDateString('sv-SE')`)).toEqual(['raw-date-format'])
    expect(rules(`const s = at.toLocaleTimeString('sv-SE', { hour: '2-digit' })`)).toEqual(['raw-date-format'])
    expect(rules(`const s = new Date(iso).toLocaleString('sv-SE')`)).toEqual(['raw-date-format'])
    expect(rules(`const s = expiresAtDate.toLocaleString('sv-SE')`)).toEqual(['raw-date-format'])
    expect(rules(`const s = count.toLocaleString('sv-SE')`)).toEqual([])
    expect(rules(`const s = formatDateTime(iso)`)).toEqual([])
  })

  it('flags a date formatter that would write English month first', () => {
    expect(rules(`const f = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' })`)).toEqual(['month-first-date'])
    expect(rules(`const f = new Intl.DateTimeFormat('en-US', { day: 'numeric' })`)).toEqual(['month-first-date'])
    expect(rules(`const f = new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'sv-SE', { day: 'numeric' })`)).toEqual(['month-first-date'])
    expect(rules(`const s = format.dateTime(new Date(iso), { dateStyle: 'long' })`)).toEqual(['month-first-date'])
    expect(rules(`const f = new Intl.DateTimeFormat(intlDateLocale(locale), { day: 'numeric' })`)).toEqual([])
    expect(rules(`const f = new Intl.DateTimeFormat('sv-SE', { day: 'numeric' })`)).toEqual([])
    expect(rules(`const f = new Intl.DateTimeFormat(locale, { month: 'long' })`, 'components/onboarding/journey/OnboardingJourney.tsx')).toEqual([])
  })

  it('flags three dots in UI text, not spreads, key placeholders or example ids', () => {
    expect(rules(`const b = <Button>{busy ? 'Sparar...' : 'Spara'}</Button>`)).toEqual(['three-dot-ellipsis'])
    expect(rules(`const i = <Input placeholder="Sök konto..." />`)).toEqual(['three-dot-ellipsis'])
    expect(rules(`const d = <div>\n  Analyserar fil...\n</div>`)).toEqual(['three-dot-ellipsis'])
    expect(rules(`const b = <Button>{busy ? 'Sparar…' : 'Spara'}</Button>`)).toEqual([])
    expect(rules(`const x = { ...rest, id: '3f1a...' }`)).toEqual([])
  })

  it('flags a dash standing for an empty value, not a separator between values', () => {
    expect(rules(`const c = <td>{value ?? '–'}</td>`)).toEqual(['dash-placeholder'])
    expect(rules(`const c = <span>–</span>`)).toEqual(['dash-placeholder'])
    expect(rules(`const c = <td>{value ?? '-'}</td>`)).toEqual([])
    expect(rules(`const c = <span>{from} – {to}</span>`)).toEqual([])
  })
})

describe('findInMessages', () => {
  const found = (json: string) => findInMessages('messages/sv.json', json).map((f: { where: string; rule: string }) => `${f.where} ${f.rule}`)

  it('flags American spelling in the English catalogue, not a placeholder or the header name', () => {
    const en = (value: string) =>
      findInMessages('messages/en.json', ['{', '  "a": {', `    "b": ${JSON.stringify(value)}`, '  }', '}'].join('\n')).map((f: { rule: string }) => f.rule)
    expect(en('Swedish company or organization')).toEqual(['en-spelling'])
    expect(en('Confirm your e-mail address')).toEqual(['en-spelling'])
    expect(en('Extracted from {analyzed} of {total} pages')).toEqual([])
    expect(en('Send it as Authorization: Bearer')).toEqual([])
    expect(en('{count, plural, =1 {1 document from e-mail} other {# documents from e-mail}}')).toEqual(['en-spelling'])
    expect(en('{count, plural, =1 {1 document from email} other {# documents from email}}')).toEqual([])
    expect(en('{share, number} of {total}')).toEqual([])
  })

  it('flags three dots and em dashes in message text', () => {
    const json = ['{', '  "common": {', '    "saving": "Sparar...",', '    "note": "Kan inte tas bort — bara inaktiveras.",', '    "range": "Dag 1–28",', '    "ok": "Sparar…"', '  }', '}'].join('\n')
    expect(found(json)).toEqual(['messages/sv.json:3 three-dot-ellipsis', 'messages/sv.json:4 em-dash-in-text'])
  })

  it('flags a percent written the other language\'s way', () => {
    expect(found('{\n  "a": "Moms {rate}%",\n  "b": "25 % moms"\n}')).toEqual(['messages/sv.json:2 percent-spacing'])
    expect(findInMessages('messages/en.json', '{\n  "a": "VAT {rate} %",\n  "b": "25% VAT"\n}').map((f: { where: string; rule: string }) => `${f.where} ${f.rule}`)).toEqual(['messages/en.json:2 percent-spacing'])
  })

  it('flags the English mail spelling in Swedish text, not Gmail', () => {
    expect(found('{\n  "a": "Koden från mailet",\n  "b": "Koppla Gmail",\n  "c": "Koden från mejlet"\n}')).toEqual(['messages/sv.json:2 mail-spelling'])
  })

  it('flags the one-word idag, igår, imorgon and istället in Swedish text', () => {
    expect(found('{\n  "a": "Förfaller idag",\n  "b": "Förfaller i dag",\n  "c": "Inaktivera det istället",\n  "d": "Idaho"\n}')).toEqual(['messages/sv.json:2 sv-split-adverb', 'messages/sv.json:4 sv-split-adverb'])
  })

  it('flags straight quotes in Swedish text, not in a prompt handed to an AI', () => {
    expect(
      found(
        '{\n  "a": "Använd \\"Glömt lösenord?\\" för en länk",\n  "b": "Använd ”Glömt lösenord?” för en länk",\n  "c": "anropa get_task med kind \\"bookkeep\\""\n}',
      ),
    ).toEqual(['messages/sv.json:2 sv-straight-quote'])
  })

  it('flags verifikation in Swedish UI text, the app\'s word is verifikat', () => {
    expect(found('{\n  "a": "Ny verifikation",\n  "b": "Nytt verifikat"\n}')).toEqual(['messages/sv.json:2 term-verifikat'])
    expect(rules(`const p = <p>{n} verifikationer</p>`)).toEqual(['term-verifikat'])
    expect(rules(`const k = { keywords: 'verifikat verifikation' }`)).toEqual([])
  })

  it('leaves an API key placeholder alone', () => {
    expect(found('{\n  "a": "byt gnubok_sk_... mot din nyckel"\n}')).toEqual([])
  })
})

describe('findUiUniformityFindings', () => {
  const dirs: string[] = []
  afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

  it('walks app, components and extensions and skips tests', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-uniformity-'))
    dirs.push(root)
    const write = (rel: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
      fs.writeFileSync(path.join(root, rel), body)
    }
    write('components/a/A.tsx', `export const A = () => <div className="shadow-md" />\n`)
    write('app/p/page.tsx', `export default () => <div className="duration-500" />\n`)
    write('components/a/__tests__/A.test.tsx', `const x = <div className="shadow-md" />\n`)
    write('lib/x.ts', `export const c = 'shadow-md'\n`)
    const found = findUiUniformityFindings(root)
    expect(found.map((f: { where: string; rule: string }) => `${f.where} ${f.rule}`)).toEqual([
      'app/p/page.tsx:1 off-token-duration',
      'components/a/A.tsx:1 tailwind-shadow',
    ])
  })
})

describe('busy-label-without-loading', () => {
  it.each([
    "<Button onClick={save} disabled={saving}>{saving ? t('saving') : t('save')}</Button>",
    "<Button onClick={() => void send()}>\n  {busy ? tCommon('sending') : tCommon('send')}\n</Button>",
  ])('flags %s', (src) => {
    expect(rules(`const x = ${src}`)).toContain('busy-label-without-loading')
  })

  it.each([
    "<Button onClick={save} loading={saving}>{saving ? t('saving') : t('save')}</Button>",
    "<Button onClick={toggle}>{open ? t('hide') : t('show')}</Button>",
    "<Button>{t('save')}</Button>",
  ])('leaves %s alone', (src) => {
    expect(rules(`const x = ${src}`)).not.toContain('busy-label-without-loading')
  })
})
