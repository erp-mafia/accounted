/**
 * ui-uniformity guard: the design-system rules that drifted because nothing
 * checked them (buttons, motion, popovers and menus, details).
 *
 * A 2026-09-24 scan of main found that the one design rule CI enforced (the
 * radius ladder) had 9 strays, while the unenforced ones had drifted into
 * five button heights, six animation speeds, four easing curves, ~22
 * hand-styled popovers, 16 hover tints and 14 arbitrary text sizes. The sweep
 * that shipped with this guard brought every rule below to zero, so any
 * finding is a hard failure.
 *
 * Class tokens are read from string literals in the TypeScript AST (JSX
 * attributes, cn() arguments, constants), never from comments.
 *
 * Rules (Stil v3 since 2026-11-01):
 *   button-height-override  a <Button> whose className sets a height (h-*,
 *                           min-h-*, py-*). Pick a size: default (h-7, rows,
 *                           lists, dialogs), toolbar (h-8, the toolbar
 *                           height), lg (h-11), icon (h-7), icon-toolbar (h-8).
 *   toolbar-button-size     a <Button> in a toolbar position that is not
 *                           size="toolbar" / "icon-toolbar": beside a 32px
 *                           toolbar control (pickers, ToolbarSearch,
 *                           SegmentedControl) or in the top bar (PageHeader
 *                           action, or a hand-rolled .page-header). A button
 *                           shorter or taller than the picker beside it was
 *                           the visible symptom (KPI "Anpassa", 2026-09-24).
 *   pill-button             rounded-full on a <Button>: buttons are 6px
 *                           rectangles, set once in components/ui/button.tsx.
 *   small-caps-label        `uppercase` beside tracking or a label size: every
 *                           label is 12px in sentence case (Stil v3), never
 *                           tracked capitals.
 *   tracked-label           wide letter spacing (tracking-wide, -wider,
 *                           -widest) on a 12px label, also through
 *                           [&_th]:: the uppercase is gone (small-caps-label),
 *                           and TH_CLASS sets labels without tracking.
 *   underline-offset        a link underlined at another offset than the 3px
 *                           the link primitives use (Button link, AttnLine,
 *                           QUIET_LINK_CLASS). A dotted hint underline is a
 *                           different mark and passes.
 *   hand-rolled-field       a native <select>, <input> or <textarea> that
 *                           draws its own field (bg-control, shadow-raised,
 *                           border-border) instead of composing FIELD_CLASS:
 *                           heights drifted to 36px and the focus halo and
 *                           the invalid hairline went missing.
 *   hand-appended-kr        formatAmount(x) or formatWholeKr(x) followed by
 *                           " kr" written by hand: the plain space lets "kr"
 *                           wrap away from the number, where formatCurrency
 *                           keeps them together with a no-break space.
 *   own-currency-format     a screen building its own Intl currency format
 *                           instead of calling formatCurrency.
 *   sv-split-adverb         "idag", "igår", "imorgon", "istället" in Swedish
 *                           text: the app writes "i dag", "i går", "i morgon",
 *                           "i stället", the form Språkrådet recommends.
 *   sv-straight-quote       straight double quotes in Swedish text: Swedish
 *                           quotes with ” on both sides. A prompt handed to an
 *                           AI (get_task, company_id, a skill's name) keeps its
 *                           straight quotes: they are code there.
 *   own-amount-format       toLocaleString with minimumFractionDigits: 2 and no
 *                           maximum: a third decimal shows ("123,457") where
 *                           formatAmount always writes two.
 *   hand-rolled-file-size   a file size built with toFixed and a typed unit
 *                           ("1.5 KB"): screens wrote KB and kB and the
 *                           English decimal point; formatFileSize (useFormat)
 *                           writes one form in the UI language.
 *   state-icon-size         an icon drawn at 24px or more: icons are 16px in
 *                           rows and 20px in state blocks (EmptyState,
 *                           LoadError, a drop zone, a running import), where
 *                           the older screens drew 24 to 48px. The few
 *                           deliberate larger marks are named in
 *                           STATE_ICON_EXEMPT.
 *   filled-box              a padded box on the muted fill (bg-muted, a radius,
 *                           p-3 or more) inside the panel: summaries, stat
 *                           tiles and review headers drew their own card.
 *                           They sit flat, divided by a hairline. Code
 *                           blocks (font-mono) keep their fill.
 *   eleven-px-off-tile      text-[11px] on anything but a count or key tile
 *                           (a fixed h-N box) or print: labels, meta and
 *                           step names drifted to 11px beside 12px ones.
 *   dialog-width-class      a width class (max-w-*, w-[...]) on a DialogContent:
 *                           a dialog takes one of the four sizes (size=
 *                           confirm 440, form 560, wide 720, document), and a
 *                           bare max-w-* loses to the size's sm:max-w on a
 *                           desktop anyway, so it was dead (the payment
 *                           dialogs meant to set one payment beside its
 *                           invoice and stayed at 560px). Convention 13.
 *   dialog-title-size       a text size on a DialogTitle: the title is 15px,
 *                           set once in components/ui/dialog.tsx; some were
 *                           20px and one 13px. The public BankID signing
 *                           dialogs keep the public pages' 20px heading.
 *   en-spelling             American spelling in en.json (organization,
 *                           color, authorize, analyze) or "e-mail": the
 *                           English catalogue is British (cancelled,
 *                           organisation) and writes "email".
 *   native-checkbox         an <input type="checkbox"> outside components/ui:
 *                           the browser's box beside the Checkbox primitive
 *                           (a 16px ink box) on the next form.
 *   radio-look              a native radio without the 16px ink look
 *                           (h-4 w-4 accent-foreground): some were the
 *                           browser's blue, some 14px.
 *   button-icon-size        an icon in a <Button> set at 12 or 14px: button
 *                           icons are 16px (h-4 w-4) at every button size;
 *                           a chevron caret may be smaller.
 *   button-spinner          a SpinnerIcon rendered inside a <Button>. Pass
 *                           loading={...}; the button owns the spinner.
 *   busy-label-without-loading  a <Button> whose label turns into a running
 *                           one ({saving ? t('saving') : ...}) but that passes
 *                           no loading={...}: it shows no busy state. Pass the
 *                           same flag as loading.
 *   off-token-duration      a duration other than 100 (the press), 150 (state
 *                           changes) or 300 (layout changes), or an arbitrary
 *                           duration-[..].
 *   literal-easing          ease-[cubic-bezier(...)]. Use ease-out,
 *                           ease-emphasized or ease-drawer.
 *   transition-all          animates layout properties by accident; name the
 *                           properties (transition-colors, -opacity, ...).
 *   tailwind-shadow         shadow-sm..2xl are ~3x heavier than the design
 *                           tokens. Use POPOVER_SURFACE_CLASS or
 *                           shadow-[var(--shadow-md)] (or -sm, -lg) on overlays.
 *   faded-border            border-border/NN. The border token is calibrated
 *                           for full opacity.
 *   hover-tint              a hover background other than secondary/35 (table
 *                           and list rows) or secondary/60 (everything else).
 *   raw-palette             Tailwind's rainbow/gray palettes or an arbitrary
 *                           hex colour. Use the theme tokens.
 *   native-dialog           window.confirm / window.alert / alert(), and a bare
 *                           confirm(message) or prompt(message) where nothing in
 *                           the file declares that name (the browser's own). Use
 *                           useDestructiveConfirm() from destructive-confirm-dialog.
 *   focus-not-visible       focus:ring-*. Rings are keyboard-only:
 *                           focus-visible:ring-*.
 *   off-scale-text          text-[Npx] outside the scale 11 (count and key
 *                           tiles only) / 12 / 13 / 15 / 20.
 *   decorative-animation    animate-bounce, animate-ping, animate-scale-in.
 *   icon-in-paragraph       an icon (a tag named *Icon or Icon) inside a <p>.
 *                           Every icon from @/components/icons renders a
 *                           <div> (the animated package's wrapper), and the
 *                           HTML parser closes a <p> where a <div> starts, so
 *                           the server HTML and the hydrated tree disagree.
 *                           Use a <div> for the text block.
 *   see-through-sticky      a sticky element filled with a see-through tint
 *                           (bg-muted is about 7 %): the rows scrolled under it
 *                           show through its text.
 *   month-first-date        a date formatter that would write English month
 *                           first ("Dec 21, 2026"): new Intl.DateTimeFormat
 *                           given a bare locale, 'en' or 'en-US' or its own
 *                           mapping, or next-intl's format.dateTime. Dates
 *                           read day first in both languages: take the locale
 *                           from intlDateLocale (lib/utils) or use useFormat().
 *                           The onboarding journey keeps its own (exempt).
 *   raw-date-format         toLocaleDateString / toLocaleTimeString, or
 *                           toLocaleString on a date. Each call site picked its
 *                           own shape ("2026-05-11", "11 maj 2026", seconds or
 *                           not, a 12-hour clock in English); the house
 *                           helpers in lib/utils are formatDate, formatDateLong,
 *                           formatDateTime, formatTime and formatMonth.
 *   three-dot-ellipsis      "Sparar..." in UI text: the app writes the one
 *                           character "…" ("Sparar…").
 *   dash-placeholder        an en or em dash standing for an empty value: the
 *                           empty value is "-" everywhere (lists, DefEmpty,
 *                           formatDate's unreadable date).
 *   full-divider            a divider drawn as a 1px border (border-t,
 *                           border-b, border-y, border-t-2, divide-y
 *                           divide-border)
 *                           beside the 0.5px hairlines every other list and
 *                           section divides with. A line that carries its own
 *                           colour (a red rule, a split button's seam) or is
 *                           dashed is a different line and passes.
 *   long-date-without-locale  formatDateLong(date) from lib/utils in a client
 *                           component: it writes Swedish month names under the
 *                           English UI. Use useFormat()'s formatDateLong, or
 *                           pass the locale ('sv' on a Swedish-only screen).
 *   cancel-not-ghost        an outline <Button> that only says Avbryt
 *                           ({t('cancel')}, {tCommon('cancel')}, "Avbryt"): the
 *                           dismiss is the quiet ghost button, the primary is
 *                           the one raised choice (convention 13).
 *   failure-above-footer    a red <p> or <div className="... text-destructive">{error}
 *                           drawn right before a <DialogFooter> (or as the
 *                           last thing in the block before it): a dialog says why
 *                           its action failed with DialogFailure inside the
 *                           footer (12px, the consequence's place), as
 *                           ConfirmDialog and the destructive confirm do
 *                           (convention 17).
 *
 * The message catalogues (messages/sv.json, messages/en.json) are read too:
 *   three-dot-ellipsis      a message written with "..." instead of "…".
 *   em-dash-in-text         a message with an em dash; the house punctuation
 *                           is a colon, comma or semicolon (a range keeps its
 *                           en dash: "1–28").
 *   term-verifikat          "verifikation" in Swedish UI text: the menu, the
 *                           list and the app call it a verifikat (ett
 *                           verifikat, verifikatet, verifikaten). Search
 *                           aliases in code keep the old word on purpose.
 *   mail-spelling           "mail", "mailet" in Swedish text: the app writes
 *                           "mejl", "mejlet" (the address field is "E-post").
 *   percent-spacing         a percent written the other language's way:
 *                           Swedish "25 %" (with a space), English "25%".
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const UI_DIRS = ['app', 'components', 'extensions']
const IGNORE_DIRS = new Set(['node_modules', '.next', '__tests__'])

// The button primitive defines its own hover states.
const HOVER_TINT_EXEMPT = new Set(['components/ui/button.tsx'])

/** Public signing pages, whose headings are 20px like the rest of the public pages. */
// The old inbox still asks with the browser's confirm() three times; four open
// pull requests touch the file, so it is converted when they have landed.
const NATIVE_DIALOG_PENDING = new Set(['components/extensions/general/InvoiceInboxWorkspace.tsx'])

/** Every name a file declares itself: a bare confirm() there is the file's own, not the browser's. */
function declaredNames(sf) {
  const names = new Set()
  const bind = (name) => {
    if (!name) return
    if (ts.isIdentifier(name)) names.add(name.text)
    else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) if (ts.isBindingElement(el)) bind(el.name)
    }
  }
  const walk = (node) => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) bind(node.name)
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) names.add(node.name.text)
    if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) names.add(node.name.text)
    if (ts.isImportClause(node) && node.name) names.add(node.name.text)
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return names
}

/** A label key that says an action is running ("saving", "sending", ...): its button passes loading. */
const BUSY_LABEL_RE = /(saving|sending|creating|loading|deleting|working|processing|booking|registering|removing|connecting|importing|checking|verifying)/i

const DIALOG_TITLE_EXEMPT = new Set(['components/signing/SigningPage.tsx', 'components/pending-operations/BankIdLinkPage.tsx'])
// The voucher editor widens past `document` while its side pane is open, on purpose.
// The other three are in files open pull requests change; they move to a size after those land.
const DIALOG_WIDTH_EXEMPT = new Set([
  'components/bookkeeping/NewJournalEntryDialog.tsx',
  'app/(dashboard)/expenses/page.tsx',
  'app/(dashboard)/transactions/page.tsx',
  'components/bookkeeping/TemplateBookDialog.tsx',
])

/** Larger marks on purpose: a photo placeholder, the public signing receipt, the year-end badge, the phone prompt in BankID. */
const STATE_ICON_EXEMPT = new Set([
  'app/anstalld/receipt-screen.tsx',
  'components/signing/SigningPage.tsx',
  'components/bookkeeping/year-end/ResultStep.tsx',
  'components/auth/BankIdAuth.tsx',
])

/** The onboarding journey keeps its own dates: it stays as it is (founder call 2026-12-12). */
const MONTH_FIRST_EXEMPT = new Set([
  'components/onboarding/journey/OnboardingJourney.tsx',
  'components/onboarding/books/engines/cash-draw.ts',
])

const TEXT_SCALE = new Set(['11', '12', '13', '15', '20'])
const DURATIONS = new Set(['0', '100', '150', '300'])
const ALLOWED_HOVER_TINTS = new Set(['secondary/35', 'secondary/60'])

const PALETTE =
  'red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone'
// Matched against the utility with its variants already peeled off.
const PALETTE_RE = new RegExp(
  `^(?:bg|text|border(?:-[trblxy])?|ring|ring-offset|outline|from|via|to|fill|stroke|divide|decoration|caret|accent|placeholder|shadow)-(?:${PALETTE})-\\d{2,3}(?:/\\d+)?$`,
)
const HEX_RE = /^[a-z-]+-\[#[0-9a-fA-F]{3,8}\]/

// Leading variants (md:, hover:, data-[state=open]:, group-[.x]:) are
// peeled off before matching the utility itself.
function splitVariants(token) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < token.length; i++) {
    const c = token[i]
    if (c === '[') depth++
    else if (c === ']') depth--
    else if (c === ':' && depth === 0) {
      parts.push(token.slice(start, i))
      start = i + 1
    }
  }
  return { variants: parts, utility: token.slice(start).replace(/^!/, '') }
}

// A label set in tracked capitals: `uppercase` beside tracking or a label
// size. An input that uppercases what is typed (a registration number) is
// not a label and passes.
const LABEL_SIZE_RE = /^text-(?:xs|\[(?:9|10|10\.5|11|11\.5|12|12\.5)px\])$/
export function isSmallCapsLabel(tokens) {
  const utilities = tokens.map((t) => splitVariants(t).utility)
  if (!utilities.includes('uppercase')) return false
  return utilities.some((u) => u.startsWith('tracking-') || LABEL_SIZE_RE.test(u))
}

// The tint tokens carry their own alpha (globals.css); any other colour is
// see-through with a /NN. bg-background/95 with a blur is the top bar's look.
const SEE_THROUGH_FILL_RE = /^bg-(?:(?:muted|secondary|accent)(?:\/\d+)?|(?:primary|destructive|warning|success)\/\d+)$/

/** The see-through fill of a sticky element's class list, or null. */
export function seeThroughSticky(tokens) {
  const utilities = tokens.map((t) => splitVariants(t).utility)
  if (!utilities.includes('sticky')) return null
  return utilities.find((u) => SEE_THROUGH_FILL_RE.test(u)) ?? null
}

// A side border drawn at the default 1px, and the divide colour that draws
// divide-y at 1px. The hairline versions are border-*-hairline,
// border-t-total and divide-y-hairline (app/globals.css).
const FULL_DIVIDER_RE = /^(?:border-[tblrxy]|border-t-2|divide-y)$/
// A border colour other than the default ones (border-border, border-input)
// makes the line a different line: a red rule, a seam, a heavy result rule.
const OWN_LINE_RE = /^border-(?!border$|input$|hairline$|[tblrxy]-|[tblrxy]$|0$|2$|solid$)[a-z]/

/** True for wide tracking on a 12px label (with or without uppercase). */
export function isTrackedLabel(tokens) {
  const utilities = tokens.map((t) => splitVariants(t).utility)
  if (utilities.includes('uppercase')) return false // small-caps-label says it
  return utilities.some((u) => /^tracking-wide(?:r|st)?$/.test(u)) && utilities.some((u) => LABEL_SIZE_RE.test(u))
}

/** The divider in a class list that is drawn at 1px instead of a hairline, or null. */
export function fullDivider(tokens) {
  const utilities = tokens.map((t) => splitVariants(t).utility)
  const divider = utilities.find((u) => FULL_DIVIDER_RE.test(u))
  if (!divider) return null
  // divide-y with a colour of its own (a red list of failed rows) is a different line.
  if (divider === 'divide-y') return utilities.some((u) => u.startsWith('divide-') && u !== 'divide-y' && u !== 'divide-border') ? null : 'divide-y'
  if (utilities.some((u) => OWN_LINE_RE.test(u) || u === 'border-dashed' || u === 'border-dotted')) return null
  return divider
}

/** Rules that judge a single class token. Returns a rule name or null. */
export function classifyToken(token, file) {
  const { variants, utility } = splitVariants(token)

  let m = utility.match(/^duration-(\d+)$/)
  if (m && !DURATIONS.has(m[1])) return 'off-token-duration'
  if (/^duration-\[/.test(utility)) return 'off-token-duration'
  if (/^ease-\[/.test(utility)) return 'literal-easing'
  if (utility === 'transition-all') return 'transition-all'
  if (/^shadow-(?:sm|md|lg|xl|2xl)$/.test(utility)) return 'tailwind-shadow'
  if (/^border(?:-[trblxy])?-border\/\d+$/.test(utility)) return 'faded-border'
  if (/^animate-(?:bounce|ping|scale-in)$/.test(utility)) return 'decorative-animation'

  m = utility.match(/^text-\[(\d+(?:\.\d+)?)px\]$/)
  if (m && !TEXT_SCALE.has(m[1])) return 'off-scale-text'

  if (PALETTE_RE.test(utility) || HEX_RE.test(utility)) return 'raw-palette'

  if (variants.includes('focus') && /^ring(?:-|$)/.test(utility) && utility !== 'ring-0') {
    return 'focus-not-visible'
  }

  m = utility.match(/^bg-((?:muted|accent|secondary)(?:\/\d+)?)$/)
  if (m && variants.includes('hover') && !HOVER_TINT_EXEMPT.has(file) && !ALLOWED_HOVER_TINTS.has(m[1])) {
    return 'hover-tint'
  }
  return null
}

// h-auto is allowed: link-style and multi-line buttons opt out of the fixed height.
// 32px controls that define a toolbar row, and overlays whose contents are
// not part of the row they are opened from.
const TOOLBAR_CONTROLS = new Set(['FyPicker', 'ContextPicker', 'ToolbarSearch', 'SegmentedControl', 'ReportDateRange', 'FiscalYearSelector'])
const OVERLAY_CONTENT = new Set(['Dialog', 'DialogContent', 'SheetContent', 'AlertDialogContent', 'DropdownMenuContent', 'PopoverContent', 'SlideOver'])
const TOOLBAR_SIZES = new Set(['toolbar', 'icon-toolbar'])
// Wrappers a toolbar button sits in without leaving the row: a menu or popover
// trigger, a tooltip, or the plain box that pushes it to the row's end (ml-auto;
// any other box may be a block below the row, so it does not count).
const TOOLBAR_WRAPPERS = new Set(['DropdownMenu', 'DropdownMenuTrigger', 'Popover', 'PopoverTrigger', 'Tooltip', 'TooltipTrigger'])
const ROW_PUSHER_RE = /(?:^|[\s"'`])ml-auto(?:[\s"'`]|$)/
const PAGE_HEADER_CLASS_RE = /(?:^|[\s"'`])page-header(?:[\s"'`]|$)/

const HEIGHT_TOKEN_RE = /^(?:min-h|h|py)-(?!auto$)/

function tagName(node) {
  const t = node.tagName
  return ts.isIdentifier(t) ? t.text : null
}

function stringsIn(node, out = []) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text)
  else if (ts.isTemplateExpression(node)) {
    out.push(node.head.text)
    node.templateSpans.forEach((s) => out.push(s.literal.text))
  }
  // forEachChild stops at the first truthy callback result, so the callback
  // must not return the accumulator.
  ts.forEachChild(node, (c) => {
    stringsIn(c, out)
  })
  return out
}

function jsxTag(node) {
  const opening = ts.isJsxElement(node) ? node.openingElement : node
  return ts.isIdentifier(opening.tagName) ? opening.tagName.text : null
}

// Direct JSX children, looking through {cond && <X/>}, ternaries and fragments.
function jsxChildren(el) {
  const out = []
  const visit = (c) => {
    if (ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c)) out.push(c)
    else if (ts.isJsxExpression(c) || ts.isBinaryExpression(c) || ts.isConditionalExpression(c) || ts.isParenthesizedExpression(c) || ts.isJsxFragment(c)) {
      ts.forEachChild(c, visit)
    }
  }
  el.children.forEach(visit)
  return out
}

// A plain <div>/<span> whose class list pushes it to the end of a row.
function isRowPusher(el) {
  if (!['div', 'span'].includes(jsxTag(el))) return false
  const attrs = (ts.isJsxElement(el) ? el.openingElement : el).attributes.properties
  return attrs.some((a) => ts.isJsxAttribute(a) && a.name.getText() === 'className' && a.initializer && ROW_PUSHER_RE.test(a.initializer.getText()))
}

// Every <Button> under `node`, not descending into overlays.
function buttonsWithin(node, out = []) {
  const visit = (n) => {
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = jsxTag(n)
      if (tag && OVERLAY_CONTENT.has(tag)) return
      if (tag === 'Button') out.push(ts.isJsxElement(n) ? n.openingElement : n)
    }
    ts.forEachChild(n, visit)
  }
  visit(node)
  return out
}

function buttonSize(opening, sf) {
  const attr = opening.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'size')
  if (!attr) return 'default'
  return attr.initializer ? attr.initializer.getText(sf).replace(/["'{}]/g, '') : 'default'
}

// A tag that renders an icon: an import from @/components/icons (all named
// *Icon), a local *Icon component, or an icon held in a variable (`Icon`,
// `item.icon`).
const ICON_TAG_RE = /^(?:[A-Z]\w*Icon|Icon)$|\.(?:icon|Icon)$/

function containsTag(node, sf, test) {
  let found = false
  const visit = (n) => {
    if (found) return
    if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && test(n.tagName.getText(sf))) {
      found = true
      return
    }
    ts.forEachChild(n, visit)
  }
  ts.forEachChild(node, visit)
  return found
}

// "Sparar..." or "Hämtar kunder ..." as text; not a spread, not "gnubok_sk_..."
// (a placeholder for a key, which is code), not an example id ("3f1a...").
const THREE_DOTS_RE = /[\p{L})] ?\.\.\.(?=\s|$)/u
const DASH_PLACEHOLDERS = new Set(['–', '—'])

// A date the call formats: `new Date(...)`, or a name that says it is one
// (`expiresAtDate`, `createdAt`, `row.updated_at` is a string, not matched).
const DATE_NAME_RE = /(?:Date|At)$/
function isDateLike(node, sf) {
  if (ts.isNewExpression(node)) return node.expression.getText(sf) === 'Date'
  if (ts.isParenthesizedExpression(node)) return isDateLike(node.expression, sf)
  if (ts.isIdentifier(node)) return DATE_NAME_RE.test(node.text)
  if (ts.isPropertyAccessExpression(node)) return DATE_NAME_RE.test(node.name.text)
  return false
}

// Whether `name` is bound by a declaration in a block around `node` (the
// `const { formatDateLong } = useFormat()` that shadows an import), below the
// file's own top level.
function bindsName(binding, name) {
  if (ts.isIdentifier(binding)) return binding.text === name
  return binding.elements.some((e) => !ts.isOmittedExpression(e) && bindsName(e.name, name))
}
function declaredInScope(node, name) {
  for (let n = node.parent; n && !ts.isSourceFile(n); n = n.parent) {
    if (ts.isBlock(n) && n.statements.some((st) => ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => bindsName(d.name, name)))) return true
    if (ts.isFunctionLike(n) && n.parameters.some((p) => bindsName(p.name, name))) return true
  }
  return false
}

// A JSX text that is all its element holds (`<span>–</span>`), not a
// separator between two values (`{from} – {to}`).
function isOnlyChild(node) {
  const el = node.parent
  return ts.isJsxElement(el) && el.children.every((c) => c === node || (ts.isJsxText(c) && !c.text.trim()))
}

// A string a person reads: a JSX attribute value (placeholder, title,
// aria-label) or a JSX child, also through `cond ? 'a' : 'b'`, `a ?? 'b'`
// and `(...)`.
function isUiText(node) {
  let n = node.parent
  while (n && (ts.isConditionalExpression(n) || ts.isBinaryExpression(n) || ts.isParenthesizedExpression(n))) n = n.parent
  return !!n && (ts.isJsxAttribute(n) || ts.isJsxExpression(n))
}

// The published legal texts (terms, DPA, privacy) keep their wording until a
// legal review changes it.
const LEGAL_TEXT_RE = /^app\/\(public\)\/(?:terms|dpa|privacy|subprocessors)\//

// An icon set at 12 or 14px.
const SMALL_ICON_RE = /(?<![\w:-])(?:h-3(?:\.5)? w-3(?:\.5)?|w-3(?:\.5)? h-3(?:\.5)?|size-3(?:\.5)?)(?![\w.-])/

// A button whose whole label is the dismiss: "Avbryt", a message key named
// cancel or *_cancel (t('cancel'), t('form_cancel')), or one of two such
// keys (`cancelLabel ?? t('cancel')`, `done ? t('close') : t('cancel')`).
const CANCEL_CALL_RE = /^\w+\((['"])(?:[\w.]*_)?cancel\1\)$/
function isCancelExpression(e, sf) {
  if (ts.isParenthesizedExpression(e)) return isCancelExpression(e.expression, sf)
  if (ts.isConditionalExpression(e)) return isCancelExpression(e.whenTrue, sf) || isCancelExpression(e.whenFalse, sf)
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return isCancelExpression(e.right, sf)
  return CANCEL_CALL_RE.test(e.getText(sf))
}
function isCancelLabel(el, sf) {
  const parts = el.children.filter((c) => !(ts.isJsxText(c) && !c.text.trim()))
  if (parts.length !== 1) return false
  const only = parts[0]
  if (ts.isJsxText(only)) return only.text.trim() === 'Avbryt'
  return ts.isJsxExpression(only) && !!only.expression && isCancelExpression(only.expression, sf)
}

// A call to a bare-number formatter: formatAmount(x) or formatWholeKr(x).
const isBareNumberCall = (e) => !!e && ts.isCallExpression(e) && ts.isIdentifier(e.expression) && ['formatAmount', 'formatWholeKr'].includes(e.expression.text)

// A number fixed with toFixed, followed by a typed file-size unit.
const isToFixedCall = (e) => !!e && ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === 'toFixed'
const FILE_UNIT_RE = /^\s*[kKMG]i?B\b/

/** All findings in one source file. `file` is the path relative to the source root. */
export function findInSource(file, text) {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  const findings = []
  // formatDateLong taken from lib/utils (not from useFormat) in a client file.
  const isClient = /^\s*['"]use client['"]/.test(text)
  const rawLongDate = isClient && sf.statements.some(
    (st) =>
      ts.isImportDeclaration(st) &&
      st.moduleSpecifier.text === '@/lib/utils' &&
      st.importClause?.namedBindings &&
      ts.isNamedImports(st.importClause.namedBindings) &&
      st.importClause.namedBindings.elements.some((e) => e.name.text === 'formatDateLong'),
  )
  const push = (node, rule, detail) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    findings.push({ file, where: `${file}:${line + 1}`, rule, detail })
  }

  const toolbarButtons = new Map()
  const markToolbar = (opening) => toolbarButtons.set(opening.pos, opening)
  let ownNames = null

  const visit = (node) => {
    if (ts.isJsxElement(node)) {
      // A {cond && <p className="... text-destructive">} right before a <DialogFooter>.
      const raw = node.children.filter((c) => !(ts.isJsxText(c) && c.containsOnlyTriviaWhiteSpaces))
      const lastOf = (el) => {
        if (!ts.isJsxElement(el)) return null
        const inner = el.children.filter((k) => !(ts.isJsxText(k) && k.containsOnlyTriviaWhiteSpaces))
        return inner[inner.length - 1] ?? null
      }
      raw.forEach((sibling, i) => {
        const next = raw[i + 1]
        if (!next || !(ts.isJsxElement(next) || ts.isJsxSelfClosingElement(next)) || jsxTag(next) !== 'DialogFooter') return
        // Right before the footer, or the last thing in the block right before it.
        const c = ts.isJsxExpression(sibling) ? sibling : lastOf(sibling)
        if (!c || !ts.isJsxExpression(c) || !c.expression || !ts.isBinaryExpression(c.expression)) return
        if (c.expression.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) return
        let right = c.expression.right
        while (ts.isParenthesizedExpression(right)) right = right.expression
        if (!ts.isJsxElement(right) || !['p', 'div'].includes(jsxTag(right))) return
        // Only a failure held in state ({error}): a fixed validation sentence stays in the body.
        const body = right.children.filter((k) => !(ts.isJsxText(k) && k.containsOnlyTriviaWhiteSpaces))
        if (body.length !== 1 || !ts.isJsxExpression(body[0]) || !body[0].expression) return
        // A value from state (error, state.error, error ?? blocked), not a translated sentence.
        const isStateValue = (e) =>
          ts.isIdentifier(e) ||
          ts.isPropertyAccessExpression(e) ||
          (ts.isParenthesizedExpression(e) && isStateValue(e.expression)) ||
          (ts.isBinaryExpression(e) &&
            [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind) &&
            isStateValue(e.left) &&
            isStateValue(e.right))
        if (!isStateValue(body[0].expression)) return
        const cls = right.openingElement.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'className')
        if (cls && /\btext-destructive\b/.test(cls.getText(sf))) push(c, 'failure-above-footer', 'p.text-destructive')
      })
      const kids = jsxChildren(node)
      if (kids.some((k) => TOOLBAR_CONTROLS.has(jsxTag(k)))) {
        for (const k of kids) {
          if (jsxTag(k) === 'Button') markToolbar(ts.isJsxElement(k) ? k.openingElement : k)
          else if (TOOLBAR_WRAPPERS.has(jsxTag(k)) || isRowPusher(k)) buttonsWithin(k).forEach(markToolbar)
        }
      }
      const cls = node.openingElement.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'className')
      if (cls && PAGE_HEADER_CLASS_RE.test(cls.getText(sf))) buttonsWithin(node).forEach(markToolbar)
    }
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && tagName(node) === 'PageHeader') {
      const action = node.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'action')
      if (action?.initializer) buttonsWithin(action.initializer).forEach(markToolbar)
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      // Import specifiers and object keys are not class lists.
      if (!ts.isImportDeclaration(node.parent) && !ts.isExportDeclaration(node.parent)) {
        const tokens = node.text.split(/\s+/).filter(Boolean)
        for (const token of tokens) {
          const rule = classifyToken(token, file)
          if (rule) push(node, rule, token)
        }
        if (isSmallCapsLabel(tokens)) push(node, 'small-caps-label', 'uppercase')
        if (isTrackedLabel(tokens)) push(node, 'tracked-label', 'tracking-wide*')
        if (!tokens.includes('decoration-dotted')) {
          const offset = tokens.find((t) => /^underline-offset-(?!\[3px\]$)/.test(splitVariants(t).utility))
          if (offset) push(node, 'underline-offset', offset)
        }
        const divider = fullDivider(tokens)
        if (divider) push(node, 'full-divider', divider)
      }
    }

    if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'className' && node.initializer) {
      const fill = seeThroughSticky(stringsIn(node.initializer).flatMap((s) => s.split(/\s+/)))
      if (fill) push(node, 'see-through-sticky', fill)
    }

    if (ts.isJsxElement(node) && tagName(node.openingElement) === 'Button' && isCancelLabel(node, sf)) {
      const variant = node.openingElement.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'variant')
      if (variant?.initializer && variant.initializer.getText(sf).replace(/["'{}]/g, '') === 'outline') {
        push(node, 'cancel-not-ghost', 'variant="outline"')
      }
    }

    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && !file.startsWith('components/ui/')) {
      const cls = node.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'className')?.initializer
      const flat = cls ? stringsIn(cls).join(' ') : ''
      if (
        ['DialogTitle', 'AlertDialogTitle'].includes(tagName(node) ?? '') &&
        !DIALOG_TITLE_EXEMPT.has(file) &&
        /(?:^|\s)(?:text-(?:xs|sm|base|lg|xl|2xl|3xl)|text-\[\d+px\])(?:\s|$)/.test(flat)
      ) {
        push(node, 'dialog-title-size', tagName(node))
      }
      if (
        tagName(node) === 'DialogContent' &&
        !DIALOG_WIDTH_EXEMPT.has(file) &&
        /(?:^|\s)(?:[a-z0-9]+:)*(?:max-w|w)-(?!full(?:\s|$))\S+/.test(flat)
      ) {
        push(node, 'dialog-width-class', 'DialogContent')
      }
      if (/(?:^|\s)text-\[11px\](?:\s|$)/.test(flat) && !/(?:^|\s)h-(?:4|4\.5|5|6)(?:\s|$)/.test(flat)) {
        push(node, 'eleven-px-off-tile', tagName(node))
      }
      if (
        /(?:^|\s)bg-muted(?:\/\d+)?(?:\s|$)/.test(flat) &&
        /(?:^|\s)rounded-(?:lg|xl)(?:\s|$)/.test(flat) &&
        /(?:^|\s)p-(?:3|4|5|6)(?:\s|$)/.test(flat) &&
        !/(?:^|\s)font-mono(?:\s|$)/.test(flat)
      ) {
        push(node, 'filled-box', tagName(node))
      }
    }

    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      /^[A-Z]\w*Icon$/.test(tagName(node) ?? '') &&
      !file.startsWith('components/ui/') &&
      !STATE_ICON_EXEMPT.has(file)
    ) {
      const cls = node.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'className')?.initializer
      if (cls && stringsIn(cls).some((v) => /(?:^|\s)h-(?:6|7|8|9|10|11|12|14|16)(?:\s|$)/.test(v))) {
        push(node, 'state-icon-size', tagName(node))
      }
    }

    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ['select', 'input', 'textarea'].includes(tagName(node) ?? '')) {
      const attr = (name) => node.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === name)
      const type = attr('type')?.initializer?.getText(sf) ?? ''
      const cls = attr('className')?.initializer
      if (tagName(node) === 'input' && /^["']checkbox["']$/.test(type) && !file.startsWith('components/ui/')) {
        push(node, 'native-checkbox', 'input')
      }
      if (tagName(node) === 'input' && /^["']radio["']$/.test(type)) {
        const text = cls ? stringsIn(cls).join(' ') : ''
        if (!/(?:^|\s)sr-only(?:\s|$)/.test(text) && !(/(?:^|\s)h-4(?:\s|$)/.test(text) && /(?:^|\s)accent-foreground(?:\s|$)/.test(text))) {
          push(node, 'radio-look', 'input')
        }
      }
      if (cls && !/checkbox|radio|file|hidden|range|color/.test(type)) {
        const text = cls.getText(sf)
        if (!/FIELD_CLASS/.test(text) && stringsIn(cls).some((v) => /(?:^|\s)(?:bg-control|shadow-raised|border-border)(?:\s|$)/.test(v))) {
          push(node, 'hand-rolled-field', tagName(node))
        }
      }
    }

    // `${formatAmount(x)} kr` or {formatAmount(x)} kr: the krona sign typed
    // after the number with a plain space.
    if (ts.isTemplateExpression(node)) {
      for (const span of node.templateSpans) {
        if (isBareNumberCall(span.expression) && /^ kr\b/.test(span.literal.text)) push(span, 'hand-appended-kr', `${span.expression.expression.text}(…) kr`)
        if (isToFixedCall(span.expression) && FILE_UNIT_RE.test(span.literal.text)) push(span, 'hand-rolled-file-size', span.literal.text.trim().split(/\s/)[0])
      }
    }
    if (ts.isJsxExpression(node) && isBareNumberCall(node.expression) && node.parent && 'children' in node.parent) {
      const siblings = node.parent.children
      const next = siblings[siblings.indexOf(node) + 1]
      if (next && ts.isJsxText(next) && /^\s+kr\b/.test(next.text)) push(node, 'hand-appended-kr', `${node.expression.expression.text}(…) kr`)
    }
    if (ts.isJsxExpression(node) && isToFixedCall(node.expression) && node.parent && 'children' in node.parent) {
      const siblings = node.parent.children
      const next = siblings[siblings.indexOf(node) + 1]
      if (next && ts.isJsxText(next) && FILE_UNIT_RE.test(next.text)) push(node, 'hand-rolled-file-size', next.text.trim().split(/\s/)[0])
    }
    if (
      file.endsWith('.tsx') &&
      ts.isNewExpression(node) &&
      node.expression.getText(sf) === 'Intl.NumberFormat' &&
      node.arguments?.some((a) => ts.isObjectLiteralExpression(a) && a.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText(sf) === 'style' && /^['"]currency['"]$/.test(p.initializer.getText(sf))))
    ) {
      push(node, 'own-currency-format', 'Intl.NumberFormat currency')
    }
    if (
      file.endsWith('.tsx') &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'toLocaleString' &&
      node.arguments.some((a) => {
        if (!ts.isObjectLiteralExpression(a)) return false
        const names = a.properties.filter(ts.isPropertyAssignment).map((p) => [p.name.getText(sf), p.initializer.getText(sf)])
        return names.some(([n, v]) => n === 'minimumFractionDigits' && v === '2') && !names.some(([n]) => n === 'maximumFractionDigits')
      })
    ) {
      push(node, 'own-amount-format', 'toLocaleString minimumFractionDigits: 2')
    }

    if (ts.isJsxElement(node) && tagName(node.openingElement) === 'Button') {
      for (const c of node.children) {
        if (!ts.isJsxSelfClosingElement(c)) continue
        const tag = c.tagName.getText(sf)
        if (!/Icon$/.test(tag) || /^Chevron/.test(tag) || tag === 'SpinnerIcon') continue
        const cls = c.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'className')
        if (cls?.initializer && stringsIn(cls.initializer).some((v) => SMALL_ICON_RE.test(v))) push(c, 'button-icon-size', tag)
      }
    }

    if (ts.isJsxElement(node) && tagName(node.openingElement) === 'Button' && containsTag(node, sf, (t) => t === 'SpinnerIcon')) {
      push(node, 'button-spinner', 'SpinnerIcon inside <Button>')
    }

    // {busy ? t('saving') : t('save')} as the label, and no loading={...}.
    if (ts.isJsxElement(node) && tagName(node.openingElement) === 'Button') {
      const hasLoading = node.openingElement.attributes.properties.some((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'loading')
      if (!hasLoading) {
        const first = node.children.find((c) => !(ts.isJsxText(c) && c.text.trim() === ''))
        const cond = first && ts.isJsxExpression(first) && first.expression && ts.isConditionalExpression(first.expression) ? first.expression : null
        const running = cond && ts.isCallExpression(cond.whenTrue) && cond.whenTrue.arguments[0] && ts.isStringLiteral(cond.whenTrue.arguments[0]) ? cond.whenTrue.arguments[0].text : null
        if (running && BUSY_LABEL_RE.test(running)) push(node, 'busy-label-without-loading', running)
      }
    }

    if (ts.isJsxElement(node) && tagName(node.openingElement) === 'p' && containsTag(node, sf, (t) => ICON_TAG_RE.test(t))) {
      push(node, 'icon-in-paragraph', '<p> holding an icon')
    }

    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && tagName(node) === 'Button') {
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || attr.name.getText(sf) !== 'className' || !attr.initializer) continue
        for (const s of stringsIn(attr.initializer)) {
          for (const token of s.split(/\s+/)) {
            if (token && HEIGHT_TOKEN_RE.test(splitVariants(token).utility)) {
              push(attr, 'button-height-override', token)
            }
            if (token && splitVariants(token).utility === 'rounded-full') {
              push(attr, 'pill-button', token)
            }
          }
        }
      }
    }

    if (
      ts.isNewExpression(node) &&
      node.expression.getText(sf) === 'Intl.DateTimeFormat' &&
      node.arguments?.length &&
      !MONTH_FIRST_EXEMPT.has(file)
    ) {
      const arg = node.arguments[0]
      const text = arg.getText(sf)
      const literal = ts.isStringLiteral(arg) ? arg.text : null
      const fine =
        (ts.isCallExpression(arg) && arg.expression.getText(sf) === 'intlDateLocale') ||
        literal === 'sv-SE' ||
        literal === 'en-GB'
      if (!fine && (literal !== null || ts.isIdentifier(arg) || ts.isConditionalExpression(arg))) {
        push(node, 'month-first-date', text)
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'dateTime' &&
      node.expression.expression.getText(sf) === 'format' &&
      !MONTH_FIRST_EXEMPT.has(file)
    ) {
      push(node, 'month-first-date', 'format.dateTime')
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      const receiver = node.expression.expression
      if (method === 'toLocaleDateString' || method === 'toLocaleTimeString') {
        push(node, 'raw-date-format', method)
      } else if (method === 'toLocaleString' && isDateLike(receiver, sf)) {
        push(node, 'raw-date-format', `${receiver.getText(sf)}.toLocaleString`)
      }
    }

    if (
      rawLongDate &&
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'formatDateLong' &&
      node.arguments.length === 1 &&
      !declaredInScope(node, 'formatDateLong')
    ) {
      push(node, 'long-date-without-locale', 'formatDateLong(date)')
    }

    if (ts.isJsxText(node) && THREE_DOTS_RE.test(node.text)) push(node, 'three-dot-ellipsis', node.text.trim())
    if (ts.isJsxText(node) && /[Vv]erifikation/.test(node.text) && !LEGAL_TEXT_RE.test(file)) push(node, 'term-verifikat', node.text.trim())
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && isUiText(node)) {
      if (THREE_DOTS_RE.test(node.text)) push(node, 'three-dot-ellipsis', node.text)
      if (DASH_PLACEHOLDERS.has(node.text)) push(node, 'dash-placeholder', node.text)
    }
    if (ts.isJsxText(node) && DASH_PLACEHOLDERS.has(node.text.trim()) && isOnlyChild(node)) push(node, 'dash-placeholder', node.text.trim())

    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const isBareAlert = ts.isIdentifier(callee) && callee.text === 'alert'
      const isWindowDialog =
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'window' &&
        ['confirm', 'alert', 'prompt'].includes(callee.name.text)
      // confirm('...') / prompt('...') with no confirm of the file's own: the browser's.
      // A confirm({ ... }) takes an object, so it is a hook's, never the browser's.
      const isBareConfirm =
        ts.isIdentifier(callee) &&
        (callee.text === 'confirm' || callee.text === 'prompt') &&
        node.arguments.length > 0 &&
        !ts.isObjectLiteralExpression(node.arguments[0]) &&
        !NATIVE_DIALOG_PENDING.has(file) &&
        !(ownNames ??= declaredNames(sf)).has(callee.text)
      if (isBareAlert || isWindowDialog || isBareConfirm) push(node, 'native-dialog', callee.getText(sf))
    }

    ts.forEachChild(node, visit)
  }
  visit(sf)
  for (const opening of toolbarButtons.values()) {
    const size = buttonSize(opening, sf)
    if (!TOOLBAR_SIZES.has(size)) push(opening, 'toolbar-button-size', `size=${size}`)
  }
  return findings
}

function walk(dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (IGNORE_DIRS.has(e.name) || e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) walk(full, out)
    else if (/\.tsx?$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

const MESSAGE_FILES = ['messages/sv.json', 'messages/en.json']
// A message line: `"key": "value",`. Keys never hold these characters, so the
// value is the text after the key's colon.
const MESSAGE_LINE_RE = /^\s*"[^"]+":\s*"(.*)",?\s*$/
// A key placeholder written in a message ("byt gnubok_sk_... mot din nyckel")
// is code the reader copies, not an ellipsis.
const CODE_DOTS_RE = /\w_\.\.\./
// A Swedish string that is a prompt for an AI: its quoted values are code.
const SV_QUOTE_CODE_RE = /get_task|company_id|unattended|create-skill|company-facts-import/
// A staged title the code stores word for word (lib/operations/salary-run-structure.ts):
// sv.json must say exactly what is stored, straight quotes included.
const SV_QUOTE_STORED_KEYS = new Set(['add_payslip_text_row'])

/** Findings in one message catalogue's text. `file` is the path relative to the source root. */
export function findInMessages(file, text) {
  const findings = []
  text.split('\n').forEach((line, i) => {
    const m = MESSAGE_LINE_RE.exec(line)
    if (!m) return
    const value = m[1]
    const where = `${file}:${i + 1}`
    if (value.includes('...') && !CODE_DOTS_RE.test(value)) findings.push({ file, where, rule: 'three-dot-ellipsis', detail: value })
    if (value.includes('—')) findings.push({ file, where, rule: 'em-dash-in-text', detail: value })
    if (file.endsWith('sv.json') && /[Vv]erifikation/.test(value)) findings.push({ file, where, rule: 'term-verifikat', detail: value })
    if (file.endsWith('sv.json') && /\b[Mm]ail(?:et|en|a|ar|ade|at|as)?\b/.test(value)) findings.push({ file, where, rule: 'mail-spelling', detail: value })
    if (file.endsWith('en.json')) {
      // ICU placeholders ({analyzed}) and the HTTP header name are code, not prose.
      const prose = value.replace(/\{\s*\w+\s*(?:,\s*(?:number|date|time)[^{}]*)?\}/g, '').replace(/Authorization(?=: Bearer| as the name)/g, '')
      if (/\b(?:[Oo]rganiz|[Cc]olors?\b|[Aa]uthoriz|[Aa]nalyz|[Ee]-mail)/.test(prose)) findings.push({ file, where, rule: 'en-spelling', detail: value })
    }
    if ((file.endsWith('sv.json') ? /[\d}]%/ : /[\d}] %/).test(value)) findings.push({ file, where, rule: 'percent-spacing', detail: value })
    if (file.endsWith('sv.json') && /\b[Ii](?:dag|går|morgon|stället)\b/.test(value)) findings.push({ file, where, rule: 'sv-split-adverb', detail: value })
    if (file.endsWith('sv.json') && value.includes('\\"') && !SV_QUOTE_CODE_RE.test(value) && !SV_QUOTE_STORED_KEYS.has(/^\s*"([^"]+)"/.exec(line)?.[1] ?? '')) findings.push({ file, where, rule: 'sv-straight-quote', detail: value })
  })
  return findings
}

/** Findings across the UI directories under `sourceRoot` (the repo's src/). */
export function findUiUniformityFindings(sourceRoot) {
  const findings = []
  for (const dir of UI_DIRS) {
    for (const full of walk(path.join(sourceRoot, dir))) {
      const file = path.relative(sourceRoot, full).split(path.sep).join('/')
      findings.push(...findInSource(file, fs.readFileSync(full, 'utf8')))
    }
  }
  for (const file of MESSAGE_FILES) {
    const full = path.join(sourceRoot, file)
    if (fs.existsSync(full)) findings.push(...findInMessages(file, fs.readFileSync(full, 'utf8')))
  }
  return findings.sort((a, b) => a.where.localeCompare(b.where, undefined, { numeric: true }))
}

export const UI_UNIFORMITY_HINTS = {
  'button-height-override': 'pick a Button size: default (h-7), toolbar (h-8), lg (h-11), icon (h-7), icon-toolbar (h-8)',
  'toolbar-button-size': 'a button in a toolbar or the top bar takes the toolbar height: size="toolbar" (or "icon-toolbar")',
  'pill-button': 'buttons are 6px rectangles: drop rounded-full, the radius lives in components/ui/button.tsx',
  'small-caps-label': 'labels are 12px/500 in sentence case: drop uppercase (and its tracking), use text-xs font-medium',
  'tracked-label': 'labels are 12px/500 without tracking, like TH_CLASS: drop tracking-wide*',
  'underline-offset': 'links underline at underline-offset-[3px], like QUIET_LINK_CLASS and the Button link variant',
  'hand-rolled-field': 'compose FIELD_CLASS (and FIELD_LINE_CLASS for one line) from components/ui/field-classes, or use Input / Textarea / Select',
  'hand-appended-kr': 'write formatCurrency(x) instead of formatAmount(x) + " kr" (whole kronor: formatCurrency(x, \'SEK\', { maximumFractionDigits: 0 })): same digits, and "kr" stays on the number\'s line',
  'own-currency-format': 'call formatCurrency(amount, currency) from lib/utils: it guards a missing or invalid currency code',
  'sv-split-adverb': 'write "i dag", "i går", "i morgon", "i stället" as two words',
  'sv-straight-quote': 'quote with ” on both sides in Swedish text (”Glömt lösenord?”), not straight quotes',
  'own-amount-format': 'call formatAmount(x) from lib/utils: exactly two decimals, the same as every other amount',
  'hand-rolled-file-size': 'use formatFileSize from useFormat() (lib/hooks/use-format): B, kB, MB, GB in the UI language',
  'state-icon-size': 'an icon is 16px in a row (h-4 w-4) and 20px in a state block (h-5 w-5); a deliberate larger mark is added to STATE_ICON_EXEMPT',
  'filled-box': 'no cards inside the panel: let the block sit flat, divided by border-t-hairline or border-b-hairline; a single object uses Card variant="object"',
  'eleven-px-off-tile': 'labels and meta are text-xs (12px); text-[11px] belongs to a count or key tile (a fixed h-4 to h-6 box)',
  'dialog-title-size': 'drop the text size: DialogTitle is 15px/500 by itself (components/ui/dialog.tsx)',
  'dialog-width-class': 'drop the width class and pass size="confirm" (440), "form" (560, the default), "wide" (720) or "document" (components/ui/dialog.tsx)',
  'en-spelling': 'write British English in en.json: organisation, colour, authorise, analyse, and "email"',
  'native-checkbox': 'use <Checkbox> from components/ui/checkbox (checked may be \'indeterminate\'; onCheckedChange gives the value)',
  'radio-look': 'give a native radio h-4 w-4 shrink-0 accent-foreground, or sr-only when a card draws the choice',
  'button-icon-size': 'a button icon is h-4 w-4 (16px); only a chevron caret may be smaller',
  'button-spinner': 'pass loading={busy} to <Button>; it renders and spaces the spinner itself',
  'busy-label-without-loading': 'the label says the action is running: pass the same flag as loading={...} so the button shows its busy state',
  'off-token-duration': 'use duration-100 for the press, duration-150 for state changes, duration-300 for layout changes',
  'literal-easing': 'use ease-out, ease-emphasized or ease-drawer',
  'transition-all': 'name the animated properties: transition-colors, transition-opacity, transition-transform, ...',
  'tailwind-shadow': 'use POPOVER_SURFACE_CLASS (components/ui/popover-surface.ts) or shadow-[var(--shadow-md)] (or -sm, -lg) on overlays',
  'faded-border': 'use full-opacity border-border',
  'hover-tint': 'use hover:bg-secondary/35 on table/list rows, hover:bg-secondary/60 elsewhere',
  'raw-palette': 'use theme tokens (foreground, muted-foreground, destructive, warning, success, ...)',
  'native-dialog': 'use useDestructiveConfirm() from components/ui/destructive-confirm-dialog',
  'focus-not-visible': 'use focus-visible:ring-* so rings only show for keyboard focus',
  'off-scale-text': 'use the text scale: text-xs 12 (labels, meta), text-sm 13 (body, rows), text-base 15 (titles), text-xl 20 (rare heading); text-[11px] only in count and key tiles',
  'decorative-animation': 'motion is functional: use animate-fade-in, stagger-enter or animate-typing-dot',
  'icon-in-paragraph': 'make the text block a <div>: an icon renders a <div>, which a <p> cannot hold (hydration mismatch)',
  'month-first-date': 'take the locale from intlDateLocale(locale) (lib/utils), or dateTime from useFormat(): dates read day first in English too ("21 Dec 2026")',
  'raw-date-format': 'use the lib/utils helpers: formatDate (2026-05-11), formatDateLong (11 maj 2026), formatDateTime (2026-05-11 14:30), formatTime (14:30), formatMonth (december 2026)',
  'three-dot-ellipsis': 'write the ellipsis as one character: "Sparar…", not "Sparar..."',
  'dash-placeholder': "an empty value is '-', as in every list and DefEmpty",
  'term-verifikat': 'the UI says verifikat (ett verifikat, verifikatet, verifikaten): Nytt verifikat, Verifikatserier',
  'mail-spelling': 'Swedish writes "mejl" / "mejlet"; the address field is "E-post"',
  'percent-spacing': 'Swedish writes a space before the percent sign ("25 %"), English does not ("25%")',
  'em-dash-in-text': 'use a colon, comma or semicolon instead of an em dash; a range keeps its en dash (1–28)',
  'long-date-without-locale': "take formatDateLong from useFormat() (lib/hooks/use-format), or pass the locale: formatDateLong(date, locale)",
  'cancel-not-ghost': 'a dismiss is variant="ghost"; the dialog\'s one primary carries the weight',
  'full-divider': 'divide with the hairline: border-t-hairline / border-b-hairline / border-y-hairline, border-t-total on a Summa row, divide-y-hairline on a list',
  'failure-above-footer': 'say the failure inside the footer: {error && <DialogFailure>{error}</DialogFailure>} as DialogFooter\'s first child (components/ui/dialog.tsx)',
  'see-through-sticky': 'give it an opaque background and lay the tint over it: POPOVER_STICKY_FILL_CLASS (components/ui/popover-surface.ts) in a popover, bg-background bg-linear-to-b from-muted to-muted on the page',
}
